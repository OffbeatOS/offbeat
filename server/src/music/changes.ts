import type { FastifyBaseLogger } from 'fastify';
import { mkdir, opendir, realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { SettingsStore } from '../settings/store.js';
import { clearTemps, copyToTemp, exists, linkToTemp, moveExact, nameKey, removeIfEmpty, renameNew, sameContent, sameEntry, syncFolder } from './moves.js';
import { downloadFolders } from '../downloads/clients.js';
import { loadLibraryOptions } from './options.js';
import { isInside, isSame, reasonFor } from './paths.js';
import type { RootFolders } from './root-folders.js';

/** Something a person has to fix or decide. Nothing in the library was changed. */
export class Blocked extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(' '));
  }
}

const moveSchema = z.object({
  do: z.literal('move'),
  from: z.string(),
  /** A name that was free, or that an earlier step frees. */
  to: z.string(),
  /** The folder `to` must really be in, once links are followed. */
  within: z.string(),
});
const copySchema = z.object({
  do: z.literal('copy'),
  source: z.string(),
  size: z.number(),
  /** The copy's first name, in the folder of `to`. */
  temp: z.string(),
  to: z.string(),
  within: z.string(),
  /**
   * The original stays in use elsewhere, so a second name for it will do, on the same disk. Undone
   * like a copy: only the names made here are removed, never the original's.
   */
  link: z.boolean().optional(),
});
const stepSchema = z.discriminatedUnion('do', [moveSchema, copySchema]);
export type Move = z.infer<typeof moveSchema>;
export type Copy = z.infer<typeof copySchema>;
export type Step = z.infer<typeof stepSchema>;

/** The change under way. */
const recordSchema = z.object({
  steps: z.array(stepSchema),
  /** How many steps were begun, kept only when a name is used by several moves. Otherwise the names on disk tell what was done. */
  begun: z.number().nullable(),
});
const KEY = 'file-changes';

/** The disk refused one step. By the time this is seen, the others are undone. */
export class StepFailed extends Error {
  constructor(
    readonly step: Step,
    override readonly cause: unknown,
  ) {
    super(reasonFor(cause));
  }
}

/**
 * Every change Offbeat makes to files in the library goes through here, one at
 * a time. The steps are written down before the first one is taken, and
 * crossed out in the same database transaction that records their result. So
 * a change is there completely or not at all: when a step fails, or Offbeat is
 * killed halfway, the steps on record are taken back, at once or at the next start.
 */
export class FileChanges {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly folders: RootFolders,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Runs work that changes or compares files while nothing else does, after undoing what was cut short before. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.then(async () => {
      if (this.settings.has(KEY)) {
        this.log.warn('A change to the music files was cut short. Putting things back.');
        await this.takeBack();
        if (this.settings.has(KEY)) {
          throw new Blocked(['An earlier change to your music files was cut short, and Offbeat cannot reach the folders to put things back. Check that their disks are mounted, then try again.']);
        }
      }
      return work();
    });
    this.last = next.catch(() => undefined);
    return next;
  }

  /**
   * Takes the steps: all copies first, under names nothing plays, then moves
   * and new names in the order given. `settle` then looks at the result, and
   * answers with what records it in the database. Throws after undoing
   * everything when any of it fails. Call only inside `exclusive`.
   *
   * `make` writes new files that moves then put in place, under a `tempName`
   * in the folder they go to. It runs once the steps are on record, so
   * whatever it leaves behind is cleared too.
   */
  async run<T>(steps: Step[], settle: () => Promise<() => T>, make?: () => Promise<void>): Promise<T> {
    if (this.settings.has(KEY)) throw new Error('Another change to the music files is not finished');
    this.writeDown(steps, isChained(steps) ? 0 : null);
    try {
      const copies = steps.filter((step) => step.do === 'copy');
      const opened = new Set<string>();
      for (const step of copies) {
        await this.attempt(step, async () => {
          const folder = await this.open(step);
          if (!opened.has(nameKey(folder))) await clearTemps(folder);
          opened.add(nameKey(folder));
          await (step.link ? linkToTemp : copyToTemp)(step.source, folder, step.size, path.basename(step.temp));
        });
      }
      if (make) {
        for (const step of steps) await this.attempt(step, () => this.open(step));
        await make();
      }
      const chained = isChained(steps);
      for (const [i, step] of steps.entries()) {
        if (chained) this.writeDown(steps, i + 1);
        await this.attempt(step, async () => {
          await this.open(step);
          if (step.do === 'copy') return renameNew(step.temp, step.to);
          return moveExact(step.from, step.to);
        });
      }
      for (const folder of new Set(steps.flatMap((s) => [path.dirname(s.to), ...(s.do === 'move' ? [path.dirname(s.from)] : [])]))) await syncFolder(folder);
      const record = await settle();
      return this.durably(() =>
        this.db.transaction(() => {
          const result = record();
          this.settings.delete(KEY);
          return result;
        }),
      );
    } catch (error) {
      await this.takeBack();
      throw error;
    }
  }

  /** Removes folders that are empty now, and the ones around them, up to but not including the music folder. */
  async tidy(folders: Iterable<string>): Promise<void> {
    const roots = this.folders.list();
    for (const start of new Set(folders)) {
      for (let folder = start; roots.some((root) => isInside(folder, root.path)); folder = path.dirname(folder)) {
        if ((await exists(folder).catch(() => true)) && !(await removeIfEmpty(folder))) break;
      }
    }
  }

  // Internals -----------------------------------------------------------------

  private async attempt(step: Step, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      throw error instanceof Blocked ? error : new StepFailed(step, error);
    }
  }

  /** Makes the folder a step puts its file in, and checks that no link leads it somewhere else. */
  private async open(step: Step): Promise<string> {
    const folder = path.dirname(step.to);
    await mkdir(folder, { recursive: true });
    const [real, within] = await Promise.all([realpath(folder), realpath(step.within)]);
    if (!isInside(real, within) && !isSame(real, within)) throw new Blocked([`${folder} leads outside ${step.within}, so it was left alone.`]);
    return folder;
  }

  /** On disk before any file moves, even if the power goes. */
  private writeDown(steps: Step[], begun: number | null) {
    this.durably(() => this.settings.set(KEY, { steps, begun }, { encrypted: false }));
  }

  /** Has the database wait for the disk, so what is written here outlives a power cut that comes right after. */
  private durably<T>(work: () => T): T {
    const usual = this.db.$client.pragma('synchronous', { simple: true }) as number;
    this.db.$client.pragma('synchronous = FULL');
    try {
      return work();
    } finally {
      this.db.$client.pragma(`synchronous = ${usual}`);
    }
  }

  /** Undoes the steps on record, last one first. What cannot be undone now stays on record for the next try. */
  private async takeBack(): Promise<void> {
    const { steps, begun } = this.settings.get(KEY, recordSchema) ?? { steps: [], begun: null };
    /** Names that steps which could not be undone still hold. Earlier steps that need one of them wait too. */
    const held = new Set<string>();
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!;
      // Never begun, so the names it speaks of are still other files'. Copies left temporary files before that.
      if (begun !== null && i >= begun && step.do === 'move') continue;
      const names = [step.do === 'move' ? step.from : step.temp, step.to].map(nameKey);
      let undone = false;
      try {
        undone = !names.some((name) => held.has(name)) && (await this.undo(step));
      } catch (error) {
        this.log.error({ err: error, step }, 'Could not undo part of a change to the music files. Offbeat tries again before it changes anything else.');
      }
      if (!undone) for (const name of names) held.add(name);
      if (begun === null || step.do === 'copy') continue;
      // One name after another: nothing before this one can be judged until it is undone.
      if (!undone) return;
      this.writeDown(steps, i);
    }
    if (held.size) return;
    // What was still being written is under a temporary name, there or put back there.
    for (const folder of new Set(steps.map((step) => path.dirname(step.to)))) await clearTemps(folder);
    this.settings.delete(KEY);
    await this.tidy(steps.map((step) => path.dirname(step.to)));
  }

  /** False when it cannot be known yet, because a disk is away. */
  private async undo(step: Step): Promise<boolean> {
    if (step.do === 'copy') {
      await rm(step.temp, { force: true });
      // Only a copy whose original is still there, byte for byte, may go.
      if ((await exists(step.to)) && (await sameContent(step.source, step.to))) await unlink(step.to);
      return true;
    }
    const [from, to] = [await exists(step.from), await exists(step.to)];
    if (to && !from) {
      // Folders go only after everything went well, so this one is missing because its disk is.
      if (!(await exists(path.dirname(step.from))) && (await this.isAway(step.from))) return false;
      await moveExact(step.to, step.from);
      return true;
    }
    if (from && to) {
      if (await sameEntry(step.from, step.to)) return true;
      // Stopped between giving the new name and letting go of the old one.
      if (await sameContent(step.from, step.to)) await unlink(step.to);
      else this.log.warn({ step }, 'Two different files are where one was being moved. Both were kept.');
      return true;
    }
    if (from) return true;
    if ((await this.isAway(step.from)) || (await this.isAway(step.to))) return false;
    this.log.warn({ step }, 'A file that was being moved is no longer in either place');
    return true;
  }

  /** Whether a file cannot be seen because its disk is not there. A folder that is no longer used counts as gone for good. */
  private async isAway(file: string): Promise<boolean> {
    const recycle = loadLibraryOptions(this.settings).recycleFolder;
    const base = [...(recycle ? [recycle] : []), ...downloadFolders(this.settings), ...this.folders.list().map((folder) => folder.path)].find((folder) => isInside(file, folder));
    // The mount point of a missing disk is an empty folder.
    return base !== undefined && !(await hasSomething(base));
  }
}

/** Whether moves hand names on to each other, as when two files swap theirs. */
function isChained(steps: Step[]): boolean {
  const names = steps.flatMap((step) => (step.do === 'move' ? [nameKey(step.from), nameKey(step.to)] : []));
  return new Set(names).size < names.length;
}

/** False for a folder that cannot be read, and for an empty one: that is what the mount point of a missing disk looks like. */
export async function hasSomething(folder: string): Promise<boolean> {
  try {
    const dir = await opendir(folder);
    try {
      return (await dir.read()) !== null;
    } finally {
      await dir.close();
    }
  } catch {
    return false;
  }
}
