import type { RenamePlan } from '@offbeat/shared';
import { eq, inArray } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles } from '../db/schema.js';
import type { SettingsStore } from '../settings/store.js';
import { tracksOf } from './albums.js';
import { artistFolder } from './artist-folder.js';
import { Blocked, type FileChanges, type Step } from './changes.js';
import type { MusicFile } from './contracts.js';
import { albumFolder } from './groups.js';
import { asOnDisk, exists, nameKey, parkedName, sameEntry } from './moves.js';
import { nameParts, renderName } from './naming.js';
import { loadLibraryOptions } from './options.js';
import { isInside, isSame } from './paths.js';
import { asQuality } from './quality.js';
import { type Target, companions, filesOf } from './removing.js';
import type { RootFolder, RootFolders } from './root-folders.js';
import { factsOf, parseStoredTags } from './tags.js';

interface Item {
  file: MusicFile;
  root: RootFolder;
  to: string;
  problem: string | null;
}

interface Plan {
  items: Item[];
  /** Covers and such that go along. */
  beside: { from: string; to: string; root: RootFolder }[];
}

/** Gives files that are in the library already the names an import would give them. */
export class Renamer {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
  ) {}

  /** What renaming would do. Nothing on disk is touched. */
  async preview(target: Target): Promise<RenamePlan> {
    return this.view(await this.plan(target));
  }

  /**
   * Renames as previewed: `token` says which preview, and when files changed
   * since, nothing happens. Files with a problem keep their names; the rest are
   * renamed all together or not at all. Rows keep their ids, so plays and queues still find them.
   */
  rename(target: Target, token: string): Promise<{ renamed: number }> {
    return this.changes.exclusive(async () => {
      const plan = await this.plan(target);
      if (this.view(plan).token !== token) throw new Blocked(['The files or their names have changed since this preview. Look at the new one first.']);
      const moving = plan.items.filter(isMoving);
      if (!moving.length) return { renamed: 0 };
      const steps = stepsFor([...moving.map((item) => ({ from: item.file.path, to: item.to, root: item.root })), ...plan.beside]);
      await this.changes.run(steps, async () => {
        // On another disk, a copy can have another time.
        const now = new Map<Item, { size: number; modifiedAt: number }>();
        for (const item of moving) {
          const info = await lstat(item.to);
          now.set(item, { size: info.size, modifiedAt: Math.trunc(info.mtimeMs) });
        }
        return () => {
          // Paths are unique, and two files can be trading theirs.
          for (const { file } of moving) this.db.update(musicFiles).set({ path: `moving:${file.id}` }).where(eq(musicFiles.id, file.id)).run();
          for (const [{ file, to }, facts] of now) {
            const { changes } = this.db.update(musicFiles).set({ path: to, ...facts }).where(eq(musicFiles.id, file.id)).run();
            if (!changes) throw new Blocked(['The library changed while files were being renamed. Try again.']);
          }
          if (!target.album) this.followFolder(target, plan.items);
        };
      });
      await this.changes.tidy(steps.flatMap((step) => (step.do === 'move' ? [path.dirname(step.from)] : [])));
      return { renamed: moving.length };
    });
  }

  // Internals -----------------------------------------------------------------

  private async plan(target: Target): Promise<Plan> {
    const { artist } = target;
    const { naming } = loadLibraryOptions(this.settings);
    const roots = this.folders.list();
    const files = filesOf(this.db, target).filter((file) => file.albumId !== null);
    const albumIds = [...new Set(files.map((file) => file.albumId!))];
    const albums = new Map<number, typeof musicAlbums.$inferSelect>();
    for (let i = 0; i < albumIds.length; i += 500) {
      for (const album of this.db.select().from(musicAlbums).where(inArray(musicAlbums.id, albumIds.slice(i, i + 500))).all()) albums.set(album.id, album);
    }
    const items: Item[] = [];
    for (const [albumId, album] of albums) {
      const owner = album.artistId === artist.id ? artist : this.db.select().from(musicArtists).where(eq(musicArtists.id, album.artistId)).get()!;
      const tracks = tracksOf(this.db, albumId);
      const folderIn = new Map<number, string | null>();
      for (const file of files.filter((f) => f.albumId === albumId)) {
        const root = roots.find((folder) => isInside(file.path, folder.path));
        if (!root) continue;
        const track = tracks.find((t) => t.fileId === file.id) ?? null;
        const facts = factsOf(parseStoredTags(file.tags), file.path);
        const segments = renderName(naming, nameParts({ artist: owner, album, tracks, track, facts, quality: asQuality(file.quality), file: file.path }), path.extname(file.path));
        // One album stays with the artist's others, whatever their folder is called. A whole artist gets the folder the template says.
        if (target.album && segments.length > 1 && naming.split('/')[0]!.trim() === '{artist}') {
          if (!folderIn.has(root.id)) folderIn.set(root.id, artistFolder(this.db, owner, root));
          segments[0] = folderIn.get(root.id) ?? segments[0]!;
        }
        const to = await asOnDisk(path.join(root.path, ...segments), root.path);
        const problem = !isInside(to, root.path) ? 'The new name is outside the music folder.' : !(await exists(file.path)) ? 'This file is not there now. Scan your music folders first.' : null;
        items.push({ file, root, to, problem });
      }
    }
    items.sort((a, b) => (a.file.path < b.file.path ? -1 : 1));
    await this.findConflicts(items);
    return { items, beside: await this.besides(items, artist.path) };
  }

  /** Marks what cannot get its name. A file that has to stay can be in the way of another, so this goes on until nothing changes. */
  private async findConflicts(items: Item[]): Promise<void> {
    const known = new Map(this.db.select({ id: musicFiles.id, path: musicFiles.path }).from(musicFiles).all().map((row) => [nameKey(row.path), row.id]));
    for (let again = true; again; ) {
      again = false;
      const moving = items.filter(isMoving);
      const leaving = new Set(moving.map((item) => nameKey(item.file.path)));
      const wanted = new Map<string, number>();
      for (const { to } of moving) wanted.set(nameKey(to), (wanted.get(nameKey(to)) ?? 0) + 1);
      for (const item of moving) {
        const key = nameKey(item.to);
        if (wanted.get(key)! > 1) item.problem = 'Another file would get the same name.';
        else if (key === nameKey(item.file.path)) {
          // Only upper and lower case differ. On a disk that tells them apart, that can still be another file.
          if ((await exists(item.to)) && !(await sameEntry(item.file.path, item.to))) item.problem = 'Another file already has this name.';
        } else if (!leaving.has(key) && ((await exists(item.to)) || known.has(key))) item.problem = 'Another file already has this name.';
        if (item.problem) again = true;
      }
    }
  }

  /** Covers, lyrics, and such of albums that leave their folder altogether for one other. What has no free place stays. */
  private async besides(items: Item[], artistPath: string | null): Promise<Plan['beside']> {
    const out: Plan['beside'] = [];
    const taken = new Set(items.map((item) => nameKey(item.to)));
    const byFolder = new Map<string, Item[]>();
    for (const item of items.filter(isMoving)) byFolder.set(albumFolder(item.file.path), [...(byFolder.get(albumFolder(item.file.path)) ?? []), item]);
    for (const [folder, moving] of byFolder) {
      const { root } = moving[0]!;
      const [to, ...others] = new Set(moving.map((item) => albumFolder(item.to)));
      if (!to || others.length || nameKey(to) === nameKey(folder)) continue;
      // What lies in the artist's own folder is about the artist, not the album.
      if (!isInside(folder, root.path) || !isInside(to, root.path) || (artistPath && isSame(folder, artistPath))) continue;
      for (const from of await companions(folder, new Set(moving.map((item) => nameKey(item.file.path))))) {
        const target = path.join(to, path.relative(folder, from));
        if (isInside(from, to) || taken.has(nameKey(target)) || (await exists(target))) continue;
        taken.add(nameKey(target));
        out.push({ from, to: target, root });
      }
    }
    return out;
  }

  /** New albums go where the artist's files are now. */
  private followFolder({ artist }: Target, items: Item[]) {
    const root = items.find((item) => artist.path && isInside(artist.path, item.root.path))?.root ?? items[0]?.root;
    if (!root) return;
    const tops = new Set(
      items
        .filter((item) => item.root.id === root.id)
        .map((item) => path.relative(root.path, isMoving(item) ? item.to : item.file.path).split(path.sep))
        .map((parts) => (parts.length > 2 ? parts[0]! : '')),
    );
    const [only] = tops;
    if (tops.size === 1 && only) this.db.update(musicArtists).set({ path: path.join(root.path, only) }).where(eq(musicArtists.id, artist.id)).run();
  }

  private view({ items, beside }: Plan): RenamePlan {
    const shown = (item: { root: RootFolder }, file: string) => path.relative(item.root.path, file).split(path.sep).join('/');
    const files = items
      .filter((item) => isMoving(item) || item.problem)
      .map((item) => ({ id: item.file.id, from: shown(item, item.file.path), to: shown(item, item.to), problem: item.problem }));
    const token = createHash('sha256')
      .update(JSON.stringify([items.map((item) => [item.file.id, item.file.path, item.to, item.problem]), beside.map(({ from, to }) => [from, to])]))
      .digest('hex');
    return { token, files, unchanged: items.length - files.length, beside: beside.length };
  }
}

const isMoving = (item: Item) => item.problem === null && item.to !== item.file.path;

/** Moves in an order that works: a file whose name another one wants steps aside first, under a name of its own. */
function stepsFor(moves: { from: string; to: string; root: RootFolder }[]): Step[] {
  const wanted = new Set(moves.map(({ to }) => nameKey(to)));
  const aside: Step[] = [];
  const last: Step[] = [];
  for (const { from, to, root } of moves) {
    let at = from;
    if (wanted.has(nameKey(from))) {
      at = path.join(path.dirname(from), parkedName());
      aside.push({ do: 'move', from, to: at, within: root.path });
    }
    last.push({ do: 'move', from: at, to, within: root.path });
  }
  return [...aside, ...last];
}
