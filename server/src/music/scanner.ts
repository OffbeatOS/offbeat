import type { ScanStatus } from '@offbeat/shared';
import { count, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { lstatSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays, rootFolders } from '../db/schema.js';
import { MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import type { SettingsStore } from '../settings/store.js';
import { type Editions, fit, fitEdition, linkFiles, tracksOf } from './albums.js';
import type { FileChanges } from './changes.js';
import type { Metadata, MusicFile } from './contracts.js';
import { type TaggedFile, groupAlbums, hintFor } from './groups.js';
import { linkPlays } from './link-plays.js';
import { exists } from './moves.js';
import { downloadFolders } from '../downloads/clients.js';
import { loadLibraryOptions } from './options.js';
import { errorCode, isInside, reasonFor } from './paths.js';
import type { Removed } from './removed.js';
import { type RootFolder, type RootFolders, removeUnusedArtist } from './root-folders.js';
import { type AudioInfo, factsOf, isAudio, parseStoredTags, readAudio } from './tags.js';
import { key, similarity } from './text.js';
import { type FoundFile, type Walked, walk } from './walk.js';

/** Files read at once. Disks and network shares slow down with more. */
const READ_AT_ONCE = 4;
const SAVE_EVERY = 50;
/** Files that matched nothing are tried again this long after, or when someone asks for a scan. */
const TRY_AGAIN_MS = 7 * 24 * 60 * 60_000;
/** `Metadata.identify` scores run to 100. Below this a guess is not worth adding an artist for. */
const SURE = 80;
const MAX_GUESSES = 2;
/** The share of a group's files that must be on an album's track list to believe a guess. */
const ENOUGH = 0.6;
/** This many failures in a row mean MusicBrainz is down, not that the albums are odd. */
const MAX_FAILURES = 3;

/** Set on a status while a scan runs; the rest is counted from the database. */
type Progress = Pick<ScanStatus, 'scanned' | 'total'>;

interface Unmatched extends TaggedFile {
  id: number;
}

/**
 * Keeps the database true to the files in the root folders. It only ever reads
 * the disk. Every step is saved as it goes, so a scan that is cut short carries
 * on where it was: files already read are known by their size and time.
 */
export class Scanner {
  readonly progress: Progress = { scanned: 0, total: null };
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly metadata: Metadata,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
    private readonly removed: Removed,
    private readonly log: FastifyBaseLogger,
    private readonly editions?: Editions,
  ) {}

  stop() {
    this.stopped = true;
  }

  /** One full scan. Answers with what kept it from being complete, or null. */
  async run({ tryAll }: { tryAll: boolean }): Promise<string | null> {
    this.stopped = false;
    this.progress.scanned = 0;
    this.progress.total = null;
    const problems: string[] = [];
    // Files that were on their way somewhere when Offbeat stopped go back first, or they would be forgotten.
    await this.changes.exclusive(async () => undefined);

    const walked: { folder: RootFolder; found: Walked }[] = [];
    for (const folder of this.folders.list()) {
      try {
        const found = await walk(folder.path, { wanted: isAudio, skip: this.notLibrary(), stopped: () => this.stopped });
        walked.push({ folder, found });
      } catch (error) {
        // An unmounted disk. Its files are remembered until it is back.
        this.log.warn({ folder: folder.path, err: error }, 'Could not scan a music folder');
        problems.push(`${folder.path}: ${reasonFor(error)}`);
      }
      if (this.stopped) return null;
    }
    this.progress.total = walked.reduce((sum, w) => sum + w.found.files.length, 0);

    for (const { folder, found } of walked) {
      const problem = await this.scanFolder(folder, found);
      if (problem) problems.push(problem);
      if (this.stopped) return null;
    }
    const trouble = await this.matchAlbums(tryAll);
    if (this.stopped) return null;
    if (trouble) problems.push(trouble);
    this.linkLoose();
    linkPlays(this.db);
    return problems.length ? problems.join(' ') : null;
  }

  counts(): { matched: number; unmatched: number } {
    const n = (where: ReturnType<typeof isNull>) => this.db.select({ n: count() }).from(musicFiles).where(where).get()?.n ?? 0;
    return { matched: n(isNotNull(musicFiles.albumId)), unmatched: n(isNull(musicFiles.albumId)) };
  }

  /** Folders that can sit inside a root folder without being part of the library. */
  private notLibrary(): string[] {
    return [loadLibraryOptions(this.settings).recycleFolder, ...downloadFolders(this.settings)].filter((p) => p !== null);
  }

  // Files ---------------------------------------------------------------------

  private async scanFolder(folder: RootFolder, found: Walked): Promise<string | null> {
    // While files are being moved, a file that is not where it was is not gone.
    const compared = await this.changes.exclusive(() => this.compare(folder, found));
    if (typeof compared === 'string') return compared;
    if (!compared) return null;
    this.progress.scanned += found.files.length - compared.length;
    const failed = await this.read(folder, compared);
    const unread = failed + found.problems.length;
    return unread ? `${unread} ${unread === 1 ? 'item' : 'items'} in ${folder.path} could not be read. Check the folder permissions for PUID and PGID.` : null;
  }

  /** Forgets files that are gone and follows ones that moved. Answers with the ones to read, or with what is wrong. */
  private async compare(folder: RootFolder, found: Walked): Promise<FoundFile[] | string | null> {
    const known = new Map(
      this.db
        .select()
        .from(musicFiles)
        .all()
        .filter((row) => isInside(row.path, folder.path))
        .map((row) => [row.path, row]),
    );
    for (const { path: at, error } of found.problems) this.log.warn({ path: at, err: error }, 'Could not look at part of a music folder');

    // The mount point of a disk that is not there is an empty folder: not a reason to forget everything.
    if (!found.files.length && known.size) {
      return `${folder.path} has no music in it now. If its disk is not mounted, mount it and scan again. Nothing was forgotten.`;
    }

    const seen = new Set(found.files.map((file) => file.path));
    const gone: MusicFile[] = [];
    for (const row of known.values()) {
      if (seen.has(row.path)) continue;
      // Unseen can also mean its folder could not be read. Only believe a plain "not there".
      if (!(await exists(row.path).catch(() => true))) gone.push(row);
      if (this.stopped) return null;
    }
    if (gone.length && !(await this.stillThere(folder, found.files))) {
      return `${folder.path} went away during the scan. Nothing was forgotten.`;
    }
    const moved = this.followMoves(gone, found.files.filter((file) => !known.has(file.path)));
    this.forget(gone.filter((row) => !moved.has(row.id)));

    const movedTo = new Set(moved.values());
    return found.files.filter((file) => {
      const row = known.get(file.path);
      return !movedTo.has(file.path) && (!row || row.size !== file.size || row.modifiedAt !== file.modifiedAt);
    });
  }

  /** Whether files this scan saw are still there, so a disk that just vanished is not taken for a clear-out. */
  private async stillThere(folder: RootFolder, files: FoundFile[]): Promise<boolean> {
    try {
      if (!(await readdir(folder.path)).length) return false;
      for (const file of [files[0]!, files.at(-1)!]) await lstat(file.path);
      return true;
    } catch {
      return false;
    }
  }

  /** A gone file and a new one with the same size and time are one file that was moved: it keeps its id and its plays. */
  private followMoves(gone: MusicFile[], added: FoundFile[]): Map<number, string> {
    const signature = (file: { path: string; size: number; modifiedAt: number }) => `${file.size}:${file.modifiedAt}:${path.extname(file.path).toLowerCase()}`;
    const candidates = new Map<string, FoundFile[]>();
    for (const file of added) candidates.set(signature(file), [...(candidates.get(signature(file)) ?? []), file]);
    const from = new Map<string, MusicFile[]>();
    for (const row of gone) from.set(signature(row), [...(from.get(signature(row)) ?? []), row]);
    const moved = new Map<number, string>();
    for (const [sign, rows] of from) {
      const targets = candidates.get(sign) ?? [];
      if (rows.length === 1 && targets.length === 1) moved.set(rows[0]!.id, targets[0]!.path);
    }
    this.db.transaction((tx) => {
      for (const [id, to] of moved) tx.update(musicFiles).set({ path: to }).where(eq(musicFiles.id, id)).run();
    });
    return moved;
  }

  private forget(rows: MusicFile[]) {
    for (let i = 0; i < rows.length; i += 500) {
      const ids = rows.slice(i, i + 500).map((row) => row.id);
      this.db.transaction((tx) => {
        tx.update(plays).set({ trackFileId: 0 }).where(inArray(plays.trackFileId, ids)).run();
        tx.delete(musicFiles).where(inArray(musicFiles.id, ids)).run();
      });
    }
    if (rows.length) this.log.info({ files: rows.length }, 'Forgot files that are no longer in the music folders');
  }

  /** Reads tags, a few files at a time, saving as it goes. Answers with how many could not be read. */
  private async read(folder: RootFolder, files: FoundFile[]): Promise<number> {
    const queue = files.values();
    let failed = 0;
    let batch: { file: FoundFile; info: AudioInfo }[] = [];
    const flush = () => {
      const save = batch;
      batch = [];
      if (save.length && !this.stopped) this.save(folder, save);
    };
    const worker = async () => {
      for (const file of queue) {
        if (this.stopped) return;
        try {
          // Read first: `batch` may be saved and replaced by another worker during the wait.
          const info = await readAudio(file.path);
          batch.push({ file, info });
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') {
            failed++;
            this.log.warn({ path: file.path, err: error }, 'Could not read a music file');
          }
        }
        this.progress.scanned++;
        if (batch.length >= SAVE_EVERY) flush();
      }
    };
    await Promise.all(Array.from({ length: READ_AT_ONCE }, worker));
    flush();
    return failed;
  }

  private save(folder: RootFolder, batch: { file: FoundFile; info: AudioInfo }[]) {
    this.db.transaction((tx) => {
      // The folder may have been removed in Settings while its files were being read.
      if (!tx.select({ id: rootFolders.id }).from(rootFolders).where(eq(rootFolders.id, folder.id)).get()) return;
      for (const { file, info } of batch) {
        // Moved or replaced while it was being read: what was read is about a file that is not here now.
        if (!isStill(file)) continue;
        const { tags, ...sound } = info;
        const row = { size: file.size, modifiedAt: file.modifiedAt, ...sound, tags: JSON.stringify(tags) };
        const before = tx.select().from(musicFiles).where(eq(musicFiles.path, file.path)).get();
        if (!before) {
          tx.insert(musicFiles).values({ path: file.path, ...row }).run();
          continue;
        }
        tx.update(musicFiles).set(row).where(eq(musicFiles.id, before.id)).run();
        const was = parseStoredTags(before.tags);
        const same = (['artist', 'albumArtist', 'album', 'title', 'track', 'disc', 'recordingMbid', 'releaseMbid', 'releaseGroupMbid'] as const).every((k) => was[k] === tags[k]);
        if (same) continue;
        // Tagged differently now, so it may be another album: match it again.
        tx.update(musicFiles).set({ albumId: null, artistId: null }).where(eq(musicFiles.id, before.id)).run();
        tx.update(musicTracks).set({ fileId: null }).where(eq(musicTracks.fileId, before.id)).run();
      }
    });
  }

  // Albums --------------------------------------------------------------------

  private async matchAlbums(tryAll: boolean): Promise<string | null> {
    const unmatched = this.db
      .select({ id: musicFiles.id, path: musicFiles.path, tags: musicFiles.tags })
      .from(musicFiles)
      .where(isNull(musicFiles.albumId))
      .all()
      .map((row): Unmatched => ({ ...row, tags: parseStoredTags(row.tags) }))
      .filter((file) => file.tags.readable);
    if (!unmatched.length) return null;
    const roots = this.folders.list();
    const library = this.libraryNames();
    const recently = Date.now() - TRY_AGAIN_MS;
    let failures = 0;
    for (const group of groupAlbums(unmatched)) {
      if (this.stopped) return null;
      const root = roots.find((folder) => isInside(group[0]!.path, folder.path));
      if (!root || (!tryAll && group.every((file) => (file.tags.triedAt ?? 0) > recently))) continue;
      try {
        if (!(await this.matchGroup(group, root.path, library))) this.markTried(group);
        failures = 0;
      } catch (error) {
        if (this.stopped) return null;
        this.log.warn({ folder: path.dirname(group[0]!.path), err: error }, 'Could not match an album');
        if (++failures >= MAX_FAILURES) return 'MusicBrainz could not be reached, so some files are not matched to albums yet. Offbeat tries again by itself.';
      }
    }
    return null;
  }

  private async matchGroup(group: Unmatched[], root: string, library: Map<string, string | null>): Promise<boolean> {
    const hint = hintFor(group, root);
    if (hint.releaseGroupMbid) {
      if (this.removed.hasAlbum(hint.releaseGroupMbid)) return false;
      if (await this.tryAlbum(group, hint.releaseGroupMbid, hint, true)) return true;
    }
    if (!hint.artist || !hint.album) return false;

    const here = library.get(`${key(hint.artist)}/${key(hint.album)}`);
    if (here && this.removed.hasAlbum(here)) return false;
    if (here && (await this.tryAlbum(group, here, hint, false))) return true;

    const { artist, album, year, trackCount } = hint;
    const guesses = (await this.metadata.identify({ artist, album, year, trackCount })).filter((guess) => guess.score >= SURE && guess.releaseGroupMbid !== here);
    for (const guess of guesses.slice(0, MAX_GUESSES)) {
      if (this.stopped) return true;
      if (this.removed.hasAlbum(guess.releaseGroupMbid)) return false;
      if (await this.tryAlbum(group, guess.releaseGroupMbid, hint, false)) return true;
    }
    return false;
  }

  /**
   * Links the group to this album if it fits. `tagged`: the files name this
   * album by its MusicBrainz id, which needs no further proof.
   */
  private async tryAlbum(group: Unmatched[], mbid: string, hint: ReturnType<typeof hintFor>, tagged: boolean): Promise<boolean> {
    const before = new Set(this.db.select({ id: musicArtists.id }).from(musicArtists).all().map((row) => row.id));
    let found;
    try {
      found = await this.metadata.ensureAlbum(mbid);
    } catch (error) {
      // Merged or removed on MusicBrainz since the files were tagged.
      if (error instanceof MusicBrainzNotFound) return false;
      throw error;
    }
    if (this.stopped) return true;
    const { album } = found;
    if (!before.has(album.artistId) && this.removed.wasArtist(this.db.select({ mbid: musicArtists.mbid }).from(musicArtists).where(eq(musicArtists.id, album.artistId)).get()?.mbid)) {
      // Another album by an artist someone took out. Only adding them again brings them back.
      removeUnusedArtist(this.db, album.artistId);
      return false;
    }
    const files = group.map((file) => factsOf(file.tags, file.path));
    let tracks = found.tracks;
    // An album that has files already keeps the edition they are.
    if (!tracksOf(this.db, album.id).some((track) => track.fileId !== null)) {
      try {
        tracks = (await fitEdition(this.metadata, this.editions, album, tracks, files, hint.releaseMbid)).tracks;
      } catch (error) {
        this.log.debug({ album: album.mbid, err: error }, 'Could not choose an edition; keeping the usual one');
      }
    }
    if (this.stopped) return true;
    const share = fit(files, tracks).matched / files.length;
    const believable = tagged || share >= 0.8 || (share >= ENOUGH && similarity(album.title, hint.album) >= 0.6);
    if (!believable) {
      if (!before.has(album.artistId)) removeUnusedArtist(this.db, album.artistId);
      return false;
    }
    linkFiles(this.db, this.settings, album.id, group.map((file) => file.id));
    return true;
  }

  /** Albums already here by artist and title, to match new files without asking MusicBrainz. Null when two share a name. */
  private libraryNames(): Map<string, string | null> {
    const names = new Map<string, string | null>();
    const rows = this.db
      .select({ mbid: musicAlbums.mbid, album: musicAlbums.title, artist: musicArtists.name })
      .from(musicAlbums)
      .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
      .all();
    for (const row of rows) {
      const name = `${key(row.artist)}/${key(row.album)}`;
      names.set(name, names.has(name) ? null : row.mbid);
    }
    return names;
  }

  private markTried(group: Unmatched[]) {
    const now = Date.now();
    this.db.transaction((tx) => {
      for (const file of group) {
        tx.update(musicFiles).set({ tags: JSON.stringify({ ...file.tags, triedAt: now }) }).where(eq(musicFiles.id, file.id)).run();
      }
    });
  }

  /** Files on an album but on none of its tracks, tried again in case its track list has changed. */
  private linkLoose() {
    const loose = this.db
      .select({ id: musicFiles.id, albumId: musicFiles.albumId })
      .from(musicFiles)
      .leftJoin(musicTracks, eq(musicTracks.fileId, musicFiles.id))
      .where(isNull(musicTracks.id))
      .all();
    const albums = new Map<number, number[]>();
    for (const { id, albumId } of loose) if (albumId !== null) albums.set(albumId, [...(albums.get(albumId) ?? []), id]);
    for (const [albumId, ids] of albums) linkFiles(this.db, this.settings, albumId, ids);
  }
}

/** Whether a file is still the one that was found. At once, so nothing can move it before the answer is used. */
function isStill(file: FoundFile): boolean {
  try {
    const now = lstatSync(file.path);
    return now.size === file.size && Math.trunc(now.mtimeMs) === file.modifiedAt;
  } catch {
    return false;
  }
}
