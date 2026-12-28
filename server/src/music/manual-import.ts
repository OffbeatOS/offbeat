import type { ImportAlbum, ImportChoice, ImportFolders, ImportGroup, ImportLook, ImportSource, PathMap, ReleaseQuality } from '@offbeat/shared';
import { eq, inArray, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { type downloads, musicAlbums, musicArtists, musicFiles, musicTracks } from '../db/schema.js';
import { isOwnFolder } from '../downloads/discard.js';
import { Blocked } from './changes.js';
import type { Metadata } from './contracts.js';
import { albumFolder, groupAlbums, hintFor } from './groups.js';
import { SURE_SCORE } from './identify.js';
import type { Importer, Incoming, Source } from './importer.js';
import { matchTracks } from './match.js';
import { nameKey } from './moves.js';
import { isInside, isSame, reasonFor } from './paths.js';
import type { Places } from './places.js';
import { removeUnusedArtist } from './root-folders.js';
import { factsOf, isAudio, readAudio } from './tags.js';
import { type FoundFile, walk } from './walk.js';

type Download = typeof downloads.$inferSelect;
/** Enough for a large box set. More is a whole library, which a scan does better. */
const MAX_FILES = 300;
/** MusicBrainz answers about one question a second, and a person is waiting. */
const MAX_GUESSES = 5;
const READ_AT_ONCE = 4;

export interface BlockedDownloads {
  get(id: number): Download | undefined;
  /** Where the client's folder is for Offbeat. */
  pathMap(clientId: string): PathMap | null;
}

/** Sorting files by hand: what is there, what each one seems to be, and putting it where a person says. */
export class ManualImport {
  /** Files read a moment ago, so choosing another album does not read them all again. */
  private readonly recent = new Map<string, Incoming>();

  constructor(
    private readonly db: Db,
    private readonly metadata: Metadata,
    private readonly importer: Importer,
    private readonly places: Places,
    private readonly blocked: BlockedDownloads,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Where to start: the places there are, and folders with files that belong to no album. Or one folder in them. */
  async folders(folder: string | null): Promise<ImportFolders> {
    if (folder !== null) return { path: path.resolve(folder), ...(await this.places.open(folder)), places: [], unmatched: [] };
    const unmatched = new Map<string, number>();
    for (const file of this.db.select({ path: musicFiles.path }).from(musicFiles).where(isNull(musicFiles.albumId)).orderBy(musicFiles.path).all()) {
      const at = albumFolder(file.path);
      unmatched.set(at, (unmatched.get(at) ?? 0) + 1);
    }
    return { path: null, parent: null, folders: [], files: 0, places: this.places.list(), unmatched: [...unmatched].map(([at, files]) => ({ path: at, files })) };
  }

  /** The files of a blocked download or a folder, in groups that look like albums. Changes nothing. */
  async look(source: ImportSource): Promise<ImportLook> {
    const { base, files, download } = await this.find(source);
    if (files.length > MAX_FILES) throw new Blocked([`There are ${files.length.toLocaleString('en')} audio files here. Choose a folder with ${MAX_FILES} or fewer.`]);
    const { read, unreadable } = await this.read(files);
    const rows = new Map<string, { id: number; albumMbid: string | null; track: string | null }>();
    for (let i = 0; i < read.length; i += 500) {
      const some = this.db
        .select({ id: musicFiles.id, path: musicFiles.path, albumMbid: musicAlbums.mbid, medium: musicTracks.medium, position: musicTracks.position })
        .from(musicFiles)
        .leftJoin(musicAlbums, eq(musicFiles.albumId, musicAlbums.id))
        .leftJoin(musicTracks, eq(musicTracks.fileId, musicFiles.id))
        .where(inArray(musicFiles.path, read.slice(i, i + 500).map((file) => file.path)))
        .all();
      for (const row of some) rows.set(nameKey(row.path), { id: row.id, albumMbid: row.albumMbid, track: row.medium === null ? null : `${row.medium}-${row.position}` });
    }
    const groups: ImportGroup[] = [];
    let guesses = 0;
    for (const group of groupAlbums(read.map((file) => ({ ...file, tags: file.info.tags })))) {
      const hint = hintFor(group, base);
      const known = [...new Set(group.map((file) => rows.get(nameKey(file.path))?.albumMbid ?? null))];
      let albumMbid = download?.albumMbid ?? hint.releaseGroupMbid ?? (known.length === 1 ? known[0]! : null);
      if (!albumMbid && hint.artist && hint.album && guesses < MAX_GUESSES) {
        guesses++;
        albumMbid = await this.guess({ artist: hint.artist, album: hint.album, year: hint.year, trackCount: hint.trackCount });
      }
      groups.push({
        artist: hint.artist,
        album: hint.album,
        albumMbid,
        files: group.map((file) => ({
          path: file.path,
          name: path.relative(base, file.path).split(path.sep).join('/'),
          size: file.size,
          modifiedAt: file.modifiedAt,
          quality: file.info.quality,
          durationMs: file.facts.durationMs,
          title: file.info.tags.title,
          track: file.info.tags.track,
          albumMbid: rows.get(nameKey(file.path))?.albumMbid ?? null,
          albumTrack: rows.get(nameKey(file.path))?.track ?? null,
        })),
      });
    }
    return { groups, unreadable, moves: files.some((file) => !this.isInLibrary(file.path)), download: download ? { id: download.id, title: download.releaseTitle, error: download.error } : null };
  }

  /** The track list of an album, and which of these files fits which track. */
  async match(albumMbid: string, paths: string[], source: ImportSource): Promise<ImportAlbum> {
    const files = await this.reread(paths.map((file) => ({ path: file })), source);
    const before = new Set(this.db.select({ id: musicArtists.id }).from(musicArtists).all().map((row) => row.id));
    const { album, tracks } = await this.metadata.ensureAlbum(albumMbid);
    const artist = this.db.select().from(musicArtists).where(eq(musicArtists.id, album.artistId)).get();
    // Only looked at. Importing adds the artist again.
    if (!before.has(album.artistId)) removeUnusedArtist(this.db, album.artistId);
    const pairs = matchTracks(files.map((file) => file.facts), tracks);
    return {
      mbid: album.mbid,
      title: album.title,
      artist: artist?.name ?? '',
      year: album.releaseDate ? Number(album.releaseDate.slice(0, 4)) : null,
      releaseMbid: album.releaseMbid,
      tracks: tracks.map((track) => ({ medium: track.medium, position: track.position, title: track.title, durationMs: track.durationMs, hasFile: track.fileId !== null })),
      matches: pairs.map(({ file, track }) => ({ path: files[file]!.path, medium: tracks[track]!.medium, position: tracks[track]!.position })),
    };
  }

  /** Puts the chosen files where they belong, all or none. Files that were not chosen stay where they are. */
  async import(source: ImportSource, choices: ImportChoice[]): Promise<{ files: number; upgraded: boolean }> {
    return this.importer.assign(async () => {
      const row = 'downloadId' in source ? this.download(source.downloadId) : null;
      const from = row ? await this.locate(row) : null;
      const files = await this.reread(choices, source);
      return {
        assignments: choices.map(({ albumMbid, releaseMbid, track }, i) => ({ file: files[i]!, inPlace: this.isInLibrary(files[i]!.path), albumMbid, releaseMbid, track })),
        download: row && from ? { source: from, remote: row.path!, albumMbid: row.albumMbid, quality: row.quality as ReleaseQuality, isOwnFolder: isOwnFolder(from.path, from.isFile, row.releaseTitle), shared: row.protocol === 'torrent' } : null,
      };
    });
  }

  // Internals -----------------------------------------------------------------

  private isInLibrary(file: string): boolean {
    return this.places.list().some((place) => place.kind === 'library' && isInside(file, place.path));
  }

  private download(id: number): Download {
    const row = this.blocked.get(id);
    if (row?.status !== 'blocked' || !row.path) throw new Blocked(['This download is not waiting for you any more.']);
    return row;
  }

  private locate(row: Download): Promise<Source> {
    return this.importer.find(row.path!, this.blocked.pathMap(row.clientId));
  }

  private async find(source: ImportSource): Promise<{ base: string; files: FoundFile[]; download: Download | null }> {
    const download = 'downloadId' in source ? this.download(source.downloadId) : null;
    const from: Source = download
      ? await this.locate(download)
      : await this.places.of((source as { path: string }).path).then(({ path: folder }) => ({ path: folder, folder, isFile: false }));
    if (from.isFile) {
      const info = await lstat(from.path);
      return { base: from.folder, files: isAudio(from.path) ? [{ path: from.path, size: info.size, modifiedAt: Math.trunc(info.mtimeMs) }] : [], download };
    }
    const { files } = await walk(from.path, { wanted: isAudio }).catch((error: unknown) => {
      throw new Blocked([`${from.path}: ${reasonFor(error)}`]);
    });
    return { base: from.path, files, download };
  }

  /** Files as they are now, once each is known to be in a place it may be read from, and to be the one that was shown. */
  private async reread(wanted: { path: string; size?: number; modifiedAt?: number }[], source: ImportSource): Promise<Incoming[]> {
    const from = 'downloadId' in source ? await this.locate(this.download(source.downloadId)) : null;
    const found: FoundFile[] = [];
    for (const { path: given, size, modifiedAt } of wanted) {
      const file = path.resolve(given);
      if (from) {
        const allowed = from.isFile ? isSame(file, from.path) : isInside(file, from.path);
        if (!allowed || !(await this.isPlain(file, from.folder))) throw new Blocked([`${path.basename(file)} is not part of this download.`]);
      } else await this.places.of(file);
      const info = await lstat(file).catch(() => null);
      const now = info?.isFile() && isAudio(path.basename(file)) ? { path: file, size: info.size, modifiedAt: Math.trunc(info.mtimeMs) } : null;
      if (!now || (size !== undefined && now.size !== size) || (modifiedAt !== undefined && now.modifiedAt !== modifiedAt)) {
        throw new Blocked([`${path.basename(file)} has changed or is gone. Look at the files again.`]);
      }
      found.push(now);
    }
    const { read, unreadable } = await this.read(found);
    if (unreadable.length) throw new Blocked([`${path.basename(unreadable[0]!)} is damaged or not really audio.`]);
    return read;
  }

  /** Whether no folder between these two is a link. */
  private async isPlain(file: string, folder: string): Promise<boolean> {
    for (let at = path.dirname(file); isInside(at, folder); at = path.dirname(at)) {
      if (!(await lstat(at).catch(() => null))?.isDirectory()) return false;
    }
    return true;
  }

  private async read(files: FoundFile[]): Promise<{ read: Incoming[]; unreadable: string[] }> {
    const out = new Array<Incoming | null>(files.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const i = next++;
        const file = files[i]!;
        const key = `${file.path}\n${file.size}\n${file.modifiedAt}`;
        let incoming = this.recent.get(key);
        if (!incoming) {
          const info = await readAudio(file.path).catch(() => null);
          if (!info?.tags.readable) continue;
          incoming = { ...file, info, facts: factsOf(info.tags, file.path) };
          if (this.recent.size >= MAX_FILES * 2) this.recent.clear();
          this.recent.set(key, incoming);
        }
        out[i] = incoming;
      }
    };
    await Promise.all(Array.from({ length: READ_AT_ONCE }, worker));
    return { read: out.filter((file) => file !== null), unreadable: files.filter((_, i) => !out[i]).map((file) => file.path) };
  }

  private async guess(hint: Parameters<Metadata['identify']>[0]): Promise<string | null> {
    try {
      const best = (await this.metadata.identify(hint))[0];
      return best && best.score >= SURE_SCORE ? best.releaseGroupMbid : null;
    } catch (error) {
      // They can still choose the album themselves.
      this.log.debug({ err: error }, 'Could not guess an album');
      return null;
    }
  }
}
