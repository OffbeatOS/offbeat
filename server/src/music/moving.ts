import type { MovePlan } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicArtists, musicFiles } from '../db/schema.js';
import { artistFolder } from './artist-folder.js';
import { Blocked, type FileChanges, type Move } from './changes.js';
import type { MusicArtist, MusicFile } from './contracts.js';
import { type Progress, aboutOneFile } from './file-job.js';
import { albumFolder } from './groups.js';
import { asOnDisk, exists, nameKey } from './moves.js';
import { safeName } from './naming.js';
import { isInside, isSame } from './paths.js';
import { companions, filesOf } from './removing.js';
import { type RootFolder, type RootFolders, freeBytes } from './root-folders.js';

/** Left free on the disk that files are moved to. */
const SPARE_BYTES = 100 * 1024 * 1024;

interface Item {
  file: MusicFile;
  from: RootFolder;
  to: string;
  problem: string | null;
}

/** One album's folder, moved in one go. */
interface Group {
  items: Item[];
  beside: { from: string; to: string }[];
}

interface Plan {
  root: RootFolder;
  /** The artist's folder there, where new albums go too. */
  home: string;
  groups: Group[];
  there: number;
  bytes: number;
  copies: boolean;
  freeBytes: number | null;
  problem: string | null;
}

/** Takes an artist's files from one music folder to another, with the names they have. */
export class ArtistMover {
  constructor(
    private readonly db: Db,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
  ) {}

  /** What moving would do. Nothing on disk is touched. */
  async preview(artist: MusicArtist, rootFolderId: number): Promise<MovePlan> {
    return this.view(await this.plan(artist, rootFolderId));
  }

  /**
   * Moves as previewed: `token` says which preview, and when files changed
   * since, nothing happens. Every album is a change of its own, there completely or
   * not at all. So a trouble halfway leaves whole albums in both places, and moving again does the rest.
   */
  async move(artist: MusicArtist, rootFolderId: number, token: string, progress: Progress): Promise<void> {
    const plan = await this.changes.exclusive(async () => {
      const now = await this.plan(artist, rootFolderId);
      if (this.view(now).token !== token) throw new Blocked(['The files have changed since this preview. Look at the new one first.']);
      if (now.problem) throw new Blocked([now.problem]);
      // New albums go there from now on, also when the move is cut short.
      this.db.update(musicArtists).set({ path: now.home }).where(eq(musicArtists.id, artist.id)).run();
      return now;
    });
    progress.total(plan.groups.reduce((sum, group) => sum + group.items.length, 0));
    for (const group of plan.groups) {
      if (progress.stopping()) return;
      for (const item of group.items) if (item.problem) progress.leave(item.file.path, item.problem);
      const left = new Set(group.items.filter((item) => item.problem));
      const leave = (item: Item, problem: string) => {
        left.add(item);
        progress.leave(item.file.path, problem);
      };
      try {
        progress.done(await this.changes.exclusive(() => this.moveGroup(plan, group, leave)));
      } catch (error) {
        const reason = aboutOneFile(error);
        if (reason === null) throw error;
        for (const item of group.items) if (!left.has(item)) leave(item, reason);
      }
    }
  }

  // Internals -----------------------------------------------------------------

  /** Answers with how many files moved. */
  private async moveGroup(plan: Plan, group: Group, leave: (item: Item, problem: string) => void): Promise<number> {
    const { root } = plan;
    const items: Item[] = [];
    // Time has passed since the plan was made: imports, scans, and people go on in between.
    for (const item of group.items.filter((i) => !i.problem)) {
      const row = this.db.select({ path: musicFiles.path }).from(musicFiles).where(eq(musicFiles.id, item.file.id)).get();
      if (row?.path !== item.file.path || !(await exists(item.file.path))) leave(item, 'It changed while files were being moved.');
      else if (await exists(item.to)) leave(item, 'Another file already has this name.');
      else items.push(item);
    }
    if (!items.length) return 0;
    const beside = [];
    // A cover stays with music that stays.
    const isWhole = items.length === group.items.length;
    for (const file of isWhole ? group.beside : []) if ((await exists(file.from)) && !(await exists(file.to))) beside.push(file);
    if (plan.copies) {
      const bytes = await sizeOf([...items.map((item) => item.file.path), ...beside.map((file) => file.from)]);
      const free = await freeBytes(root.path);
      if (free !== null && free < bytes + SPARE_BYTES) throw new Blocked([`There is no room left in ${root.path}. What was not moved yet stays where it was.`]);
    }
    const steps = [...items.map((item) => ({ from: item.file.path, to: item.to })), ...beside].map(({ from, to }): Move => ({ do: 'move', from, to, within: root.path }));
    await this.changes.run(steps, async () => {
      // On another disk, a copy can have another time.
      const now = new Map<Item, { size: number; modifiedAt: number }>();
      for (const item of items) {
        const info = await lstat(item.to);
        now.set(item, { size: info.size, modifiedAt: Math.trunc(info.mtimeMs) });
      }
      return () => {
        for (const [{ file, to }, facts] of now) {
          const { changes } = this.db.update(musicFiles).set({ path: to, ...facts }).where(eq(musicFiles.id, file.id)).run();
          if (!changes) throw new Blocked(['The library changed while files were being moved. Try again.']);
        }
      };
    });
    await this.changes.tidy(steps.map((step) => path.dirname(step.from)));
    return items.length;
  }

  private async plan(given: MusicArtist, rootFolderId: number): Promise<Plan> {
    const artist = this.db.select().from(musicArtists).where(eq(musicArtists.id, given.id)).get();
    if (!artist) throw new Blocked(['The artist is no longer in the library.']);
    const roots = this.folders.list();
    const root = roots.find((folder) => folder.id === rootFolderId);
    if (!root) throw new Blocked(['That music folder is no longer in the list.']);
    const files = filesOf(this.db, { artist, album: null });
    const there = files.filter((file) => isInside(file.path, root.path)).length;
    // Their folder there can have another name than the one they come from.
    const own = artistFolder(this.db, artist, root);
    const items: Item[] = [];
    const folderIn = new Map<number, string | null>();
    /** Its name in the other music folder. */
    const placeFor = (file: string, from: RootFolder) => {
      const parts = path.relative(from.path, file).split(path.sep);
      if (!folderIn.has(from.id)) folderIn.set(from.id, artistFolder(this.db, artist, from));
      if (own && parts.length > 1 && parts[0] === folderIn.get(from.id)) parts[0] = own;
      return asOnDisk(path.join(root.path, ...parts), root.path);
    };
    for (const file of files) {
      const from = roots.find((folder) => isInside(file.path, folder.path));
      if (!from || from.id === root.id) continue;
      const missing = !(await exists(file.path));
      items.push({ file, from, to: await placeFor(file.path, from), problem: missing ? 'This file is not there now. Scan your music folders first.' : null });
    }
    await this.findConflicts(items);

    const taken = new Set(items.map((item) => nameKey(item.to)));
    const byFolder = new Map<string, Item[]>();
    for (const item of items) byFolder.set(albumFolder(item.file.path), [...(byFolder.get(albumFolder(item.file.path)) ?? []), item]);
    const leaving = new Set(items.filter((item) => !item.problem).map((item) => nameKey(item.file.path)));
    const besides = async (folder: string, from: RootFolder): Promise<Group['beside']> => {
      const out: Group['beside'] = [];
      // Files right in a music folder say nothing about whose they are.
      if (!isInside(folder, from.path)) return out;
      for (const file of await companions(folder, leaving)) {
        const to = await placeFor(file, from);
        if (taken.has(nameKey(to)) || (await exists(to))) continue;
        taken.add(nameKey(to));
        out.push({ from: file, to });
      }
      return out;
    };
    const tops = [...new Set(items.map((item) => item.from))].flatMap((from) => {
      const name = folderIn.get(from.id);
      return name ? [{ folder: path.join(from.path, name), from }] : [];
    });
    const groups: Group[] = [];
    for (const [folder, inFolder] of byFolder) {
      const isTop = tops.some((top) => isSame(top.folder, folder));
      groups.push({ items: inFolder, beside: isTop ? [] : await besides(folder, inFolder[0]!.from) });
    }
    // What would be left alone in the artist's own folder, like a photo, goes with the last album.
    for (const { folder, from } of tops) groups.at(-1)!.beside.push(...(await besides(folder, from)));
    const names = new Set(tops.map((top) => path.basename(top.folder)));
    const home = path.join(root.path, own ?? (names.size === 1 ? [...names][0]! : safeName(artist.name)));

    const moving = items.filter((item) => !item.problem);
    const bytes = await sizeOf([...moving.map((item) => item.file.path), ...groups.flatMap((group) => group.beside.map((file) => file.from))]);
    return { root, home, groups, there, bytes, ...(await this.disk(root, moving, bytes)) };
  }

  /** Marks what cannot get its place. */
  private async findConflicts(items: Item[]): Promise<void> {
    const known = new Set(this.db.select({ path: musicFiles.path }).from(musicFiles).all().map((row) => nameKey(row.path)));
    const wanted = new Map<string, number>();
    for (const { to } of items) wanted.set(nameKey(to), (wanted.get(nameKey(to)) ?? 0) + 1);
    for (const item of items) {
      if (item.problem) continue;
      if (wanted.get(nameKey(item.to))! > 1) item.problem = 'Another file would get the same name there.';
      else if (known.has(nameKey(item.to)) || (await exists(item.to))) item.problem = 'Another file already has this name there.';
    }
  }

  /** Whether the folder can take the files, and what it costs. */
  private async disk(root: RootFolder, moving: Item[], bytes: number): Promise<Pick<Plan, 'copies' | 'freeBytes' | 'problem'>> {
    const look = (await this.folders.view()).find((folder) => folder.id === root.id)!;
    const devices = await Promise.all([root, ...new Set(moving.map((item) => item.from))].map((folder) => stat(folder.path).then((info) => info.dev, () => null)));
    const copies = devices.some((device) => device !== devices[0]);
    let problem: string | null = null;
    if (!look.writable || look.problem) problem = `Offbeat cannot move music to ${root.path}. ${look.problem ?? ''}`.trim();
    else if (copies && look.freeBytes !== null && look.freeBytes < bytes + SPARE_BYTES) problem = `There is not enough room in ${root.path} for these files.`;
    return { copies, freeBytes: look.freeBytes, problem };
  }

  private view(plan: Plan): MovePlan {
    const items = plan.groups.flatMap((group) => group.items);
    const beside = plan.groups.flatMap((group) => group.beside);
    const token = createHash('sha256')
      .update(JSON.stringify([plan.root.id, items.map((item) => [item.file.id, item.file.path, item.to, item.problem]), beside.map(({ from, to }) => [from, to])]))
      .digest('hex');
    return {
      token,
      to: plan.root.path,
      files: items.filter((item) => !item.problem).length,
      bytes: plan.bytes,
      beside: beside.length,
      there: plan.there,
      copies: plan.copies,
      freeBytes: plan.freeBytes,
      staying: items.flatMap((item) => (item.problem ? [{ path: item.file.path, problem: item.problem }] : [])),
      problem: plan.problem,
    };
  }
}

async function sizeOf(files: string[]): Promise<number> {
  let sum = 0;
  for (const file of files) sum += (await lstat(file).catch(() => null))?.size ?? 0;
  return sum;
}
