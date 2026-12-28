import { eq, inArray, or } from 'drizzle-orm';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays } from '../db/schema.js';
import { Blocked, type FileChanges, type Step, hasSomething } from './changes.js';
import type { MusicAlbum, MusicArtist, MusicFile } from './contracts.js';
import { albumFolder } from './groups.js';
import { exists, isWorkFile, nameKey } from './moves.js';
import { isInside } from './paths.js';
import type { RecycleFolder } from './recycle-folder.js';
import type { Removed } from './removed.js';
import type { RootFolders } from './root-folders.js';
import { isAudio } from './tags.js';
import { walk } from './walk.js';

export type Target = { artist: MusicArtist; album: null } | { artist: MusicArtist; album: MusicAlbum };

/** The files of an artist or album, whether or not they are on one of its tracks. */
export function filesOf(db: Db, { artist, album }: Target): MusicFile[] {
  if (album) return db.select().from(musicFiles).where(eq(musicFiles.albumId, album.id)).orderBy(musicFiles.path).all();
  const albums = db.select({ id: musicAlbums.id }).from(musicAlbums).where(eq(musicAlbums.artistId, artist.id));
  return db.select().from(musicFiles).where(or(eq(musicFiles.artistId, artist.id), inArray(musicFiles.albumId, albums))).orderBy(musicFiles.path).all();
}

/**
 * What lies beside music in a folder: covers, lyrics, logs. Empty when other
 * music is in there too, or when some of it cannot be seen: then they may belong to that.
 */
export async function companions(folder: string, leaving: ReadonlySet<string>): Promise<string[]> {
  const found = await walk(folder).catch(() => null);
  if (!found || found.problems.length) return [];
  const names = found.files.map((file) => file.path);
  if (names.some((name) => isAudio(path.basename(name)) && !leaving.has(nameKey(name)))) return [];
  return names.filter((name) => !isAudio(path.basename(name)) && !isWorkFile(path.basename(name)));
}

/** Takes artists, albums, and files out of the library. Files only ever go to the recycle folder. */
export class Remover {
  constructor(
    private readonly db: Db,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
    private readonly recycleFolder: RecycleFolder,
    private readonly removed: Removed,
  ) {}

  /** Takes single files out. Either all of them go, or none do. */
  recycle(fileIds: number[]): Promise<void> {
    return this.changes.exclusive(async () => {
      const files = this.select(fileIds);
      if (!files.length) return;
      const steps = await this.steps(files);
      await this.changes.run(steps, async () => () => this.forget(files));
      await this.changes.tidy(files.map((file) => path.dirname(file.path)));
    });
  }

  /**
   * Removes an artist with its albums, or stops wanting one album. An album
   * keeps its row, since the artist's next refresh would only bring it back, monitored.
   * Without `withFiles` the files stay where they are and belong to no album.
   * `check` runs right before, when nothing else changes files.
   */
  remove(target: Target, { withFiles, check }: { withFiles: boolean; check?: () => void }): Promise<{ files: number }> {
    return this.changes.exclusive(async () => {
      check?.();
      const { artist, album } = target;
      const files = filesOf(this.db, target);
      const steps = withFiles ? await this.steps(files, { beside: album ? [] : [artist.path] }) : [];
      await this.changes.run(steps, async () => () => {
        if (withFiles) this.forget(files);
        else this.letGo(target, files);
        if (album) this.db.update(musicAlbums).set({ monitored: false }).where(eq(musicAlbums.id, album.id)).run();
        else this.db.delete(musicArtists).where(eq(musicArtists.id, artist.id)).run();
        this.removed.noteForLists(target);
      });
      if (withFiles) await this.changes.tidy([...steps.flatMap((s) => (s.do === 'move' ? [path.dirname(s.from)] : [])), ...files.map((file) => path.dirname(file.path))]);
      return { files: files.length };
    });
  }

  // Internals -----------------------------------------------------------------

  private select(ids: number[]): MusicFile[] {
    return chunks(ids).flatMap((some) => this.db.select().from(musicFiles).where(inArray(musicFiles.id, some)).all());
  }

  /** The files' way out, and with `beside` that of the covers and such that would be left alone in their folders. */
  private async steps(files: MusicFile[], { beside }: { beside?: (string | null)[] } = {}): Promise<Step[]> {
    const roots = this.folders.list();
    const taken = new Set<string>();
    const steps: Step[] = [];
    const add = async (file: string) => {
      const move = await this.recycleFolder.move(file, taken);
      if (!move) throw new Blocked([`${file} is not in a music folder, so nothing was changed.`]);
      steps.push(move);
    };
    for (const file of files) {
      if (await exists(file.path)) {
        await add(file.path);
        continue;
      }
      const root = roots.find((folder) => isInside(file.path, folder.path));
      // Gone by itself is fine; gone with its whole disk is not.
      if (root && !(await hasSomething(root.path))) throw new Blocked([`${root.path} is empty or cannot be read. Check that its disk is mounted, then try again.`]);
    }
    if (!beside) return steps;
    const leaving = new Set(files.map((file) => nameKey(file.path)));
    const folders = new Set([...files.map((file) => albumFolder(file.path)), ...beside.filter((folder) => folder !== null)]);
    const more = new Set<string>();
    for (const folder of folders) {
      if (!roots.some((root) => isInside(folder, root.path))) continue;
      for (const file of await companions(folder, leaving)) more.add(file);
    }
    for (const file of more) await add(file);
    return steps;
  }

  private forget(files: MusicFile[]) {
    for (const ids of chunks(files.map((file) => file.id))) {
      // Kept in the history, and linked again if the music comes back.
      this.db.update(plays).set({ trackFileId: 0 }).where(inArray(plays.trackFileId, ids)).run();
      this.db.delete(musicFiles).where(inArray(musicFiles.id, ids)).run();
    }
  }

  private letGo({ artist, album }: Target, files: MusicFile[]) {
    const albums = album
      ? [album]
      : chunks([...new Set(files.map((file) => file.albumId).filter((id) => id !== null))]).flatMap((ids) => this.db.select().from(musicAlbums).where(inArray(musicAlbums.id, ids)).all());
    for (const ids of chunks(files.map((file) => file.id))) {
      this.db.update(musicTracks).set({ fileId: null }).where(inArray(musicTracks.fileId, ids)).run();
      this.db.update(musicFiles).set({ albumId: null, artistId: null }).where(inArray(musicFiles.id, ids)).run();
    }
    if (!files.length) return;
    if (album) this.removed.addAlbum(album.mbid);
    else this.removed.addArtist(artist.mbid, albums.map((a) => a.mbid));
  }
}

/** Few enough at a time for SQLite's limit on bound values. */
const chunks = <T>(items: T[], size = 500): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
