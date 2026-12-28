import type { RootFolderView } from '@offbeat/shared';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { constants } from 'node:fs';
import { access, opendir, realpath, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { downloads, musicAlbums, musicArtists, musicFiles, plays, rootFolders } from '../db/schema.js';
import { downloadFolders } from '../downloads/clients.js';
import type { SettingsStore } from '../settings/store.js';
import { isInside, isSame, overlaps, reasonFor, trimSlashes } from './paths.js';

export type RootFolder = typeof rootFolders.$inferSelect;

/** Why a folder cannot be used, for the person choosing it. */
export class FolderProblem extends Error {}

/** Refused with everything in them. */
const SYSTEM_TREES = ['/app', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/run', '/sbin', '/sys', '/usr'];
/** Refused themselves, but a folder inside can hold music. */
const SYSTEM_FOLDERS = ['/', '/home', '/media', '/mnt', '/opt', '/root', '/srv', '/tmp', '/var', '/Users', '/Volumes', '/System', '/Library'];

/** Whether a folder belongs to the system, or to Offbeat itself (`own`). */
export function isSystemFolder(folder: string, own: string[] = []): boolean {
  if (own.some((o) => overlaps(folder, o))) return true;
  if (process.platform === 'win32') {
    const drive = process.env.SystemDrive ?? 'C:';
    if (isSame(folder, `${drive}\\`) || isSame(folder, `${drive}\\Users`)) return true;
    return [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
      .filter((p) => p !== undefined)
      .some((p) => isSame(folder, p) || isInside(folder, p));
  }
  return SYSTEM_FOLDERS.some((p) => isSame(folder, p)) || SYSTEM_TREES.some((p) => isSame(folder, p) || isInside(folder, p));
}

/** The folders the library lives in. */
export class RootFolders {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
  ) {}

  list(): RootFolder[] {
    return this.db.select().from(rootFolders).orderBy(rootFolders.id).all();
  }

  /** Offbeat's own config folder, where its database is. */
  own(): string[] {
    const file = this.db.$client.name;
    return !file || file === ':memory:' ? [] : [path.dirname(path.resolve(file))];
  }

  view(): Promise<RootFolderView[]> {
    return Promise.all(this.list().map((folder) => this.look(folder)));
  }

  /** Adds a folder once it is known to be safe to use. */
  async add(input: string): Promise<RootFolder> {
    const given = input.trim();
    if (!path.isAbsolute(given) || given.includes('\0')) {
      throw new FolderProblem('Enter the full path of the folder, as Offbeat sees it (for example /music).');
    }
    const folder = trimSlashes(path.resolve(given));
    let real: string;
    try {
      real = await realpath(folder);
      if (!(await stat(real)).isDirectory()) throw new FolderProblem(`${folder} is a file, not a folder.`);
      await (await opendir(real)).close();
    } catch (error) {
      throw error instanceof FolderProblem ? error : new FolderProblem(`${folder}: ${reasonFor(error)}`);
    }
    const own = await Promise.all(this.own().map(resolved));
    // The real folder too: a link is as good a way into /etc as any.
    if (isSystemFolder(folder, own) || isSystemFolder(real, own)) throw new FolderProblem(`${folder} belongs to the system or to Offbeat itself. Choose the folder your music is in.`);
    for (const downloadsAt of downloadFolders(this.settings)) {
      if (overlaps(real, await resolved(downloadsAt))) {
        throw new FolderProblem('Music and finished downloads need separate folders, and neither can be inside the other.');
      }
    }
    for (const other of this.list()) {
      const otherReal = await resolved(other.path);
      if (isSame(folder, other.path) || isSame(real, otherReal)) throw new FolderProblem(`${other.path} is already a music folder.`);
      if (overlaps(folder, other.path) || overlaps(real, otherReal)) {
        throw new FolderProblem(`One music folder cannot be inside another, and ${other.path} is already one.`);
      }
    }
    const added = this.db.insert(rootFolders).values({ path: folder }).onConflictDoNothing().returning().get();
    if (!added) throw new FolderProblem(`${folder} is already a music folder.`);
    return added;
  }

  /**
   * Forgets a folder and its files; nothing on disk is touched. Artists that
   * were only there because of those files go too. False when there is no such folder.
   */
  remove(id: number): boolean {
    return this.db.transaction((tx) => {
      const folder = tx.select().from(rootFolders).where(eq(rootFolders.id, id)).get();
      if (!folder) return false;
      const files = tx
        .select({ id: musicFiles.id, path: musicFiles.path, artistId: musicFiles.artistId })
        .from(musicFiles)
        .all()
        .filter((file) => isInside(file.path, folder.path));
      for (let i = 0; i < files.length; i += 500) {
        const ids = files.slice(i, i + 500).map((file) => file.id);
        // Kept in the history, and linked again if the folder comes back.
        tx.update(plays).set({ trackFileId: 0 }).where(inArray(plays.trackFileId, ids)).run();
        tx.delete(musicFiles).where(inArray(musicFiles.id, ids)).run();
      }
      const artists = new Set(files.map((file) => file.artistId).filter((artist) => artist !== null));
      for (const artist of artists) removeUnusedArtist(tx as unknown as Db, artist);
      tx.delete(rootFolders).where(eq(rootFolders.id, id)).run();
      return true;
    });
  }

  private async look(folder: RootFolder): Promise<RootFolderView> {
    const view: RootFolderView = { ...folder, readable: false, writable: false, freeBytes: null, problem: null };
    try {
      const dir = await opendir(folder.path);
      const empty = (await dir.read()) === null;
      await dir.close();
      view.readable = true;
      if (empty && this.hasFiles(folder.path)) {
        view.problem = 'This folder is empty, but Offbeat knows music in it. Check that its disk is mounted.';
      }
    } catch (error) {
      return { ...view, problem: reasonFor(error) };
    }
    view.freeBytes = await freeBytes(folder.path);
    try {
      await access(folder.path, constants.W_OK);
      view.writable = true;
    } catch (error) {
      view.problem ??= `Offbeat can play what is here, but cannot add to it. ${reasonFor(error)}`;
    }
    return view;
  }

  private hasFiles(folder: string): boolean {
    return this.db.select({ path: musicFiles.path }).from(musicFiles).all().some((file) => isInside(file.path, folder));
  }
}

/** Removes an artist nobody asked for: nothing monitored, no files, and nothing downloading. */
export function removeUnusedArtist(db: Db, artistId: number): void {
  const artist = db.select().from(musicArtists).where(eq(musicArtists.id, artistId)).get();
  if (!artist || artist.monitored) return;
  const monitored = db
    .select({ id: musicAlbums.id })
    .from(musicAlbums)
    .where(and(eq(musicAlbums.artistId, artistId), eq(musicAlbums.monitored, true)))
    .get();
  const files = db
    .select({ id: musicFiles.id })
    .from(musicFiles)
    .leftJoin(musicAlbums, eq(musicFiles.albumId, musicAlbums.id))
    .where(and(isNotNull(musicFiles.albumId), sql`(${musicFiles.artistId} = ${artistId} or ${musicAlbums.artistId} = ${artistId})`))
    .get();
  const download = db
    .select({ id: downloads.id })
    .from(downloads)
    .where(and(eq(downloads.artistMbid, artist.mbid), inArray(downloads.status, ['active', 'completed', 'blocked'])))
    .get();
  if (!monitored && !files && !download) db.delete(musicArtists).where(eq(musicArtists.id, artistId)).run();
}

export async function freeBytes(folder: string): Promise<number | null> {
  try {
    const info = await statfs(folder);
    return info.bavail * info.bsize;
  } catch {
    return null;
  }
}

/** The real path, or the path as it is when it cannot be followed. */
export const resolved = (p: string): Promise<string> => realpath(p).catch(() => path.resolve(p));
