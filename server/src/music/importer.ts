import type { LibraryOptions, PathMap, ReleaseQuality } from '@offbeat/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { constants } from 'node:fs';
import { access, lstat, opendir, realpath, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isOwnFolder } from '../downloads/discard.js';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays } from '../db/schema.js';
import { downloadFolders, mayBeShared } from '../downloads/clients.js';
import { mimeTypeFor } from '../library/music-files.js';
import type { SettingsStore } from '../settings/store.js';
import { type Editions, fitEdition, tracksOf } from './albums.js';
import { artistFolder } from './artist-folder.js';
import { Blocked, type FileChanges, type Step, StepFailed } from './changes.js';
import type { ImportResult, Metadata, MusicAlbum, MusicArtist, MusicFile, MusicTrack } from './contracts.js';
import { hintFor } from './groups.js';
import { linkPlays } from './link-plays.js';
import { type Pair, matchTracks } from './match.js';
import { IncompleteCopy, asOnDisk, clearTemps, copyToTemp, exists, findCopy, freeName, nameKey, removeIfEmpty, renameFree, sameContent, tempName } from './moves.js';
import { nameParts, renderName } from './naming.js';
import { errorCode, isInside, isSame, mapPath, overlaps, reasonFor } from './paths.js';
import { optionsForArtist } from './profiles.js';
import { QUALITY_NAMES, asQuality, qualityRank } from './quality.js';
import type { RecycleFolder } from './recycle-folder.js';
import { type RootFolder, type RootFolders, freeBytes, isSystemFolder, resolved } from './root-folders.js';
import { Unusual } from './tagging/fields.js';
import type { ImportTags } from './tagging/on-import.js';
import { type AudioInfo, type FileFacts, factsOf, isAudio, readAudio } from './tags.js';
import { similarity } from './text.js';
import { type FoundFile, RECYCLE_FOLDER, walk } from './walk.js';

const IMAGE = /\.(jpe?g|png|webp)$/i;
const COVER_NAME = /^(cover|folder|front|album|artwork)\b/i;
const MAX_COVER_BYTES = 25 * 1024 * 1024;
/** What downloads bring along besides music. Only these, and what was imported, are cleaned up. */
const LEFTOVER = /\.(jpe?g|png|webp|gif|bmp|nfo|sfv|md5|ffp|txt|log|cue|m3u8?|pls|nzb|par2|url|diz|html?|srr|srs|xml|accurip|db|ini)$|^\.ds_store$/i;
/** Left free on the disk after an import. */
const SPARE_BYTES = 100 * 1024 * 1024;
const FAR_OFF_MS = 15_000;

export interface Incoming extends FoundFile {
  info: AudioInfo;
  facts: FileFacts;
}

/** Where the finished download is, with links resolved. */
export interface Source {
  path: string;
  folder: string;
  isFile: boolean;
}

/** What a file is put in the library as. */
interface Home {
  album: MusicAlbum;
  artist: MusicArtist;
  root: RootFolder;
}

/** One file to put in the library. */
interface Placement {
  file: Incoming;
  home: Home;
  /** Null for a file on the album that is not on its track list. */
  track: MusicTrack | null;
  /** The file it takes the place of. */
  old: MusicFile | null;
  target: string;
  /** Where the library has this very file already, because an earlier try was cut short. Nothing is copied or recycled then. */
  there: string | null;
  quality: ReleaseQuality;
}

interface Placed extends FoundFile {
  placement: Placement;
}

/** The download some files are from, to note that it is in the library. */
interface FromDownload {
  remote: string;
  albumMbid: string;
  incoming: Incoming[];
}

/** What is being imported, and what for. */
interface Job {
  incoming: Incoming[];
  album: MusicAlbum;
  artist: MusicArtist;
  tracks: MusicTrack[];
  pairs: Pair[];
  options: LibraryOptions;
  /** What the release was listed as. */
  promised: ReleaseQuality;
  force: boolean;
}

/**
 * Imports that are in the library, noted in the same step as their files. When
 * Offbeat stops before the download is cleaned up, or before anyone hears it
 * went well, the next try finds its answer here.
 */
const DONE_KEY = 'imports-done';
const MAX_DONE = 100;
const doneSchema = z.array(
  z.object({
    path: z.string(),
    albumMbid: z.string(),
    /** What was in the download, to tell it from a new one in the same place. */
    source: z.array(z.object({ path: z.string(), size: z.number(), modifiedAt: z.number() })),
    /** The album's folder in the library. */
    folder: z.string(),
    fileIds: z.array(z.number()),
    upgraded: z.boolean(),
  }),
);
type Done = z.infer<typeof doneSchema>[number];

/** The largest box sets have a few hundred. Matching far more would keep the whole server waiting. */
const MAX_FILES = 1000;

export interface ImportInput {
  path: string;
  /** What the job was called in the download client. A folder without that name may hold other things too. */
  title: string;
  /** Where the download client's folder is for Offbeat, when the two see it at different paths. */
  pathMap?: PathMap | null;
  albumMbid: string;
  quality: ReleaseQuality;
  force?: boolean;
  /** A torrent client goes on sharing these files, so they stay exactly as they are. */
  shared?: boolean;
}

/** A file and what a person says it is. */
export interface Assignment {
  file: Incoming;
  /** In a music folder already: it stays where it is, and only what Offbeat knows about it changes. */
  inPlace: boolean;
  albumMbid: string;
  /** The edition whose track list they chose from. */
  releaseMbid: string | null;
  /** Null puts it on the album without a track. */
  track: { medium: number; position: number } | null;
}

/** The blocked download a person took the files from. */
export interface AssignedDownload {
  source: Source;
  remote: string;
  albumMbid: string;
  quality: ReleaseQuality;
  /** Whether its folder is surely its own, so what came along with the music can be cleaned up too. */
  isOwnFolder: boolean;
  /** Its files are a torrent's, and stay exactly as they are. */
  shared: boolean;
}

/**
 * Brings finished downloads into the library. Everything is copied and checked
 * first; only then do names change, each step on record (see FileChanges), so
 * a failure at any point leaves the library as it was and the download where
 * it is. After Offbeat was stopped halfway, the same download imports again.
 *
 * What a torrent client still shares gets a second name in the library instead of a copy, where
 * the disk allows it, and is never cleaned up here.
 */
export class Importer {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly metadata: Metadata,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
    private readonly recycleFolder: RecycleFolder,
    private readonly log: FastifyBaseLogger,
    private readonly tags: ImportTags,
    private readonly editions?: Editions,
  ) {}

  import(input: ImportInput): Promise<ImportResult> {
    return this.changes
      .exclusive(() => this.run(input))
      .catch((error: unknown) => {
        if (error instanceof Blocked) return { status: 'blocked', reasons: error.reasons };
        this.log.warn({ err: error, album: input.albumMbid }, 'Could not import a download');
        return { status: 'blocked', reasons: [plainReason(error)] };
      });
  }

  private async run({ path: remote, title, pathMap = null, albumMbid, quality, force = false, shared = false }: ImportInput): Promise<ImportResult> {
    const before = await this.finishEarlier(remote, title, albumMbid, pathMap, shared);
    if (before) return before;
    const source = await this.find(remote, pathMap);
    const incoming = await this.readDownload(source);
    const { album, artist, ...found } = await this.load(albumMbid);

    const facts = incoming.map((file) => file.facts);
    const tagged = hintFor(asTagged(incoming), path.dirname(source.folder)).releaseMbid;
    const edition = await fitEdition(this.metadata, this.editions, album, found.tracks, facts, tagged).catch((error: unknown) => {
      this.log.debug({ err: error, album: albumMbid }, 'Could not choose an edition; keeping the usual one');
      return { tracks: found.tracks, undo: async () => undefined };
    });
    let done = false;
    try {
      const tracks = edition.tracks;
      const matched = matchTracks(facts, tracks);
      const job: Job = {
        incoming,
        album,
        artist,
        tracks,
        pairs: force ? fillInOrder(incoming, tracks, matched) : matched,
        options: optionsForArtist(this.db, this.settings, artist.id),
        promised: quality,
        force,
      };
      if (!force) {
        const reasons = doubts(job);
        // A smaller edition would leave files the album has now without a track.
        const have = found.tracks.filter((t) => t.fileId !== null).length;
        if (tracks.length < have) reasons.push(`The library already has ${have} tracks of this album, more than the ${tracks.length} here.`);
        if (reasons.length) throw new Blocked(reasons);
      }
      const root = await this.chooseRoot(artist, incoming.reduce((sum, file) => sum + file.size, 0));
      const plan = await this.plan(job, { album, artist, root });
      if (!plan.length) throw new Blocked(['What the library has is already as good as this download.']);
      const note = (await this.carryOut(plan, { remote, albumMbid: album.mbid, incoming }, () => shared))!;
      done = true;
      await this.finish(source, note, replacedBy(plan), shared, isOwnFolder(source.path, source.isFile, title));
      return { status: 'imported', files: plan.length, upgraded: note.upgraded };
    } finally {
      if (!done) {
        await edition.undo().catch((error: unknown) => this.log.warn({ err: error, album: albumMbid }, 'Could not go back to the previous edition'));
      }
    }
  }

  /**
   * Puts files where a person says they belong. Files from elsewhere are
   * copied in and named like any import; ones in a music folder stay where they
   * are. What a track had before goes to the recycle folder. `read` runs once
   * nothing else changes files, so what it answers stays true.
   */
  assign(read: () => Promise<{ assignments: Assignment[]; download: AssignedDownload | null }>): Promise<{ files: number; upgraded: boolean }> {
    return this.changes.exclusive(async () => {
      const { assignments, download } = await read();
      const assigned = new Set(assignments.map(({ file }) => nameKey(file.path)));
      const plan: Placement[] = [];
      for (const albumMbid of new Set(assignments.map((a) => a.albumMbid))) {
        const mine = assignments.filter((a) => a.albumMbid === albumMbid);
        plan.push(...(await this.planAssigned(mine, assigned, download?.quality ?? 'unknown')));
      }
      const there = plan.flatMap((p) => (p.there ? [nameKey(p.there)] : []));
      if (new Set(there).size < there.length) throw new Blocked(['Two of these files are exactly the same. Leave one of them out.']);
      const outside = assignments.filter((a) => !a.inPlace).map((a) => a.file);
      const isShared = (file: Incoming) => download?.shared ?? mayBeShared(this.settings, file.path);
      const done = await this.carryOut(plan, download ? { ...download, incoming: outside } : null, isShared);
      const replaced = replacedBy(plan);
      if (download?.isOwnFolder && done) await this.finish(download.source, done, replaced, download.shared, true);
      else await this.finishAssigned(outside.filter((file) => !isShared(file)), replaced);
      return { files: plan.length, upgraded: replaced.length > 0 };
    });
  }

  private async planAssigned(assignments: Assignment[], assigned: ReadonlySet<string>, promised: ReleaseQuality): Promise<Placement[]> {
    const { album, artist, tracks } = await this.load(assignments[0]!.albumMbid);
    const at = assignments.map(({ track, releaseMbid }) => {
      const index = track ? tracks.findIndex((t) => t.medium === track.medium && t.position === track.position) : -1;
      if (track && (index === -1 || releaseMbid !== album.releaseMbid)) throw new Blocked([`The track list of ${album.title} has changed. Look at the files again.`]);
      return index;
    });
    const used = at.filter((index) => index !== -1);
    if (new Set(used).size < used.length) throw new Blocked([`Two files are on the same track of ${album.title}. Choose another track for one of them.`]);
    const plan: Placement[] = [];
    const incoming: Incoming[] = [];
    const pairs: Pair[] = [];
    for (const [i, { file, inPlace }] of assignments.entries()) {
      const track = tracks[at[i]!] ?? null;
      if (!inPlace) {
        if (track) pairs.push({ file: incoming.length, track: at[i]!, by: 'position' });
        incoming.push(file);
        continue;
      }
      const root = this.folders.list().find((folder) => isInside(file.path, folder.path));
      if (!root) throw new Blocked([`${file.path} is not in a music folder any more.`]);
      const old = track?.fileId ? (this.db.select().from(musicFiles).where(eq(musicFiles.id, track.fileId)).get() ?? null) : null;
      const quality = file.info.quality === 'unknown' ? promised : file.info.quality;
      plan.push({ file, home: { album, artist, root }, track, old: old && assigned.has(nameKey(old.path)) ? null : old, target: file.path, there: file.path, quality });
    }
    if (incoming.length) {
      const root = await this.chooseRoot(artist, incoming.reduce((sum, file) => sum + file.size, 0));
      const job: Job = { incoming, album, artist, tracks, pairs, options: optionsForArtist(this.db, this.settings, artist.id), promised, force: true };
      plan.push(...(await this.plan(job, { album, artist, root }, assigned)));
    }
    return plan;
  }

  /** The album, its artist, and its tracks, from MusicBrainz when it is not in the library yet. */
  private async load(albumMbid: string): Promise<{ album: MusicAlbum; artist: MusicArtist; tracks: MusicTrack[] }> {
    let found: { album: MusicAlbum; tracks: MusicTrack[] };
    try {
      found = await this.metadata.ensureAlbum(albumMbid);
    } catch (error) {
      this.log.warn({ err: error, album: albumMbid }, 'Could not load an album to import');
      throw new Blocked(['The album could not be loaded from MusicBrainz. Try again in a while.']);
    }
    const artist = this.db.select().from(musicArtists).where(eq(musicArtists.id, found.album.artistId)).get();
    if (!artist) throw new Blocked(['The artist is no longer in the library.']);
    return { ...found, artist };
  }

  /** The answer for a download that is in the library already, after finishing what was left to do. Null for a new one. */
  private async finishEarlier(remote: string, title: string, albumMbid: string, mapping: PathMap | null, shared: boolean): Promise<ImportResult | null> {
    const done = (this.settings.get(DONE_KEY, doneSchema) ?? []).find((d) => d.path === remote && d.albumMbid === albumMbid);
    if (!done) return null;
    // Replaced or removed since: whatever this is, it is not that import.
    const files = this.db.select({ id: musicFiles.id }).from(musicFiles).where(inArray(musicFiles.id, done.fileIds)).all();
    if (files.length < done.fileIds.length) return null;
    const local = mapping ? mapPath(remote, mapping) : path.resolve(remote);
    if (local !== null && (await exists(local))) {
      const source = await this.find(remote, mapping);
      const left = source.isFile ? [await foundFile(source.path)] : (await walk(source.path, { wanted: isAudio })).files;
      const known = new Set(done.source.map(fingerprint));
      if (!left.every((file) => known.has(fingerprint(file)))) return null;
      await this.finish(source, done, [], shared, isOwnFolder(source.path, source.isFile, title));
    }
    return { status: 'imported', files: done.fileIds.length, upgraded: done.upgraded };
  }

  // The download --------------------------------------------------------------

  /** Where Offbeat sees the download, once it is known to be a safe place to read and clean up. */
  async find(remote: string, mapping: PathMap | null): Promise<Source> {
    if (!remote.trim()) throw new Blocked(['The download client did not say where the finished download is.']);
    const local = mapping ? mapPath(remote, mapping) : path.resolve(remote);
    if (local === null) {
      throw new Blocked([`The download client put this download in ${remote}, which is not inside ${mapping!.remote}. Check the finished downloads folder in Settings, Integrations.`]);
    }
    let real: string;
    let isFile: boolean;
    try {
      real = await realpath(local);
      isFile = (await stat(real)).isFile();
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        throw new Blocked([
          `Offbeat cannot find ${local}, where the download client finished the download. If it sees that folder at another path than Offbeat, set both paths for it in Settings, Integrations.`,
        ]);
      }
      throw new Blocked([`${local}: ${reasonFor(error)}`]);
    }
    if (mapping && !isInside(real, await resolved(mapping.local))) throw new Blocked([`${local} leads outside the downloads folder.`]);
    if (isSystemFolder(real, await Promise.all(this.folders.own().map(resolved)))) throw new Blocked([`${local} is not a downloads folder.`]);
    for (const root of this.folders.list()) {
      if (overlaps(real, await resolved(root.path))) throw new Blocked([`${local} is in the music folder ${root.path}. Finished downloads need a folder of their own.`]);
    }
    return { path: real, folder: isFile ? path.dirname(real) : real, isFile };
  }

  private async readDownload(source: Source): Promise<Incoming[]> {
    let files: FoundFile[];
    if (source.isFile) {
      files = isAudio(path.basename(source.path)) ? [await foundFile(source.path)] : [];
    } else {
      const found = await walk(source.path, { wanted: isAudio }).catch((error: unknown) => {
        throw new Blocked([`${source.path}: ${reasonFor(error)}`]);
      });
      const problem = found.problems[0];
      if (problem) throw new Blocked([`${problem.path}: ${reasonFor(problem.error)}`]);
      files = found.files;
    }
    if (!files.length) throw new Blocked(['There is no music in this download.']);
    if (files.length > MAX_FILES) throw new Blocked([`There are ${files.length} music files here, more than one album has.`]);
    const incoming: Incoming[] = [];
    for (const file of files) {
      try {
        const info = await readAudio(file.path);
        incoming.push({ ...file, info, facts: factsOf(info.tags, file.path) });
      } catch (error) {
        throw new Blocked([`${path.basename(file.path)}: ${reasonFor(error)}`]);
      }
    }
    // Force accepts a poor match, not files that are not music.
    const broken = incoming.filter((file) => !file.info.tags.readable);
    if (broken.length) throw new Blocked([`${list(broken.map((file) => path.basename(file.path)))} ${broken.length === 1 ? 'is' : 'are'} damaged or not really audio.`]);
    return incoming;
  }

  // The library ---------------------------------------------------------------

  /** The artist's own root folder when they have one, or else the one with the most room. */
  private async chooseRoot(artist: MusicArtist, bytes: number): Promise<RootFolder> {
    const roots = this.folders.list();
    if (!roots.length) throw new Blocked(['Add a music folder in Settings, Library first.']);
    const all = this.db.select({ path: musicFiles.path, artistId: musicFiles.artistId }).from(musicFiles).all();
    const holding =
      roots.find((root) => artist.path && isInside(artist.path, root.path)) ??
      roots
        .map((root) => ({ root, n: all.filter((file) => file.artistId === artist.id && isInside(file.path, root.path)).length }))
        .filter((c) => c.n > 0)
        .sort((a, b) => b.n - a.n)[0]?.root;
    const reasons: string[] = [];
    const usable: { root: RootFolder; free: number }[] = [];
    for (const root of holding ? [holding] : roots) {
      try {
        // The empty mount point of a missing disk takes files happily, and then hides them.
        if ((await isEmpty(root.path)) && all.some((file) => isInside(file.path, root.path))) {
          throw new Error('It is empty, but Offbeat knows music in it. Check that its disk is mounted.');
        }
        await access(root.path, constants.W_OK);
      } catch (error) {
        reasons.push(`Offbeat cannot add music to ${root.path}. ${reasonFor(error)}`);
        continue;
      }
      const free = (await freeBytes(root.path)) ?? Number.POSITIVE_INFINITY;
      if (free < bytes + SPARE_BYTES) reasons.push(`There is not enough room in ${root.path} for this album.`);
      else usable.push({ root, free });
    }
    const best = usable.sort((a, b) => b.free - a.free)[0];
    if (!best) throw new Blocked(reasons);
    return best.root;
  }

  /** What goes where. Tracks whose current file is as good are left alone, unless `force`. */
  private async plan({ incoming, album, artist, tracks, pairs, options, promised, force }: Job, home: Home, staying: ReadonlySet<string> = new Set()): Promise<Placement[]> {
    const { root } = home;
    const linkedIds = tracks.map((t) => t.fileId).filter((id) => id !== null);
    const linked = new Map(
      (linkedIds.length ? this.db.select().from(musicFiles).where(inArray(musicFiles.id, linkedIds)).all() : []).map((file) => [file.id, file]),
    );
    const paired = new Map(pairs.map((pair) => [pair.file, tracks[pair.track]!]));
    // Stay with the folder the artist already has, whatever it is called.
    const folder = options.naming.split('/')[0]!.trim() === '{artist}' ? artistFolder(this.db, artist, root) : null;
    const out: Placement[] = [];
    for (const [i, file] of incoming.entries()) {
      const track = paired.get(i) ?? null;
      const current = track?.fileId ? (linked.get(track.fileId) ?? null) : null;
      // One that is getting another track in the same go is not replaced.
      const old = current && staying.has(nameKey(current.path)) ? null : current;
      const quality = file.info.quality === 'unknown' ? promised : file.info.quality;
      if (old && (await sameContent(file.path, old.path))) {
        out.push({ file, home, track, old, target: old.path, there: old.path, quality });
        continue;
      }
      if (old && !force && qualityRank(quality, options) <= qualityRank(asQuality(old.quality), options)) continue;
      const segments = renderName(options.naming, nameParts({ artist, album, tracks, track, facts: file.facts, quality, file: file.path }), path.extname(file.path));
      if (folder && segments.length > 1) segments[0] = folder;
      const target = await asOnDisk(path.join(root.path, ...segments), root.path);
      if (!isInside(target, root.path)) throw new Blocked([`${segments.join('/')} is outside the music folder.`]);
      out.push({ file, home, track, old, target, there: await findCopy(file.path, target), quality });
    }
    // Extra files alone, with every track kept as it is, are not an upgrade.
    return force || out.some((p) => p.track) ? out : [];
  }

  /**
   * Copies everything, then swaps it in. `download` is noted as done with it, when there is one.
   * Files get their tags in the copy, when Settings asks for that. `untagged` are ones where that did not work.
   */
  private async carryOut(plan: Placement[], download: FromDownload | null, isShared: (file: Incoming) => boolean, untagged = new Set<string>()): Promise<Done | null> {
    const steps: Step[] = [];
    const taken = new Set<string>();
    const vacated = new Set<string>();
    for (const { old, there } of plan) {
      if (!old || (there && isSame(old.path, there)) || !(await exists(old.path))) continue;
      const move = await this.recycleFolder.move(old.path, taken);
      if (!move) throw new Blocked([`${old.path} is not in a music folder, so it was left alone.`]);
      steps.push(move);
      vacated.add(nameKey(old.path));
    }
    const places = new Map<Placement, string>();
    const tagged = await this.tags.prepare(plan.filter(({ there, file }) => !there && !untagged.has(file.path)).map(({ file, home, track }) => ({ path: file.path, size: file.size, modifiedAt: file.modifiedAt, known: this.known(home, track) })));
    const writing: (() => Promise<void>)[] = [];
    /** What is in the copies that got tags. */
    const written = new Map<Placement, AudioInfo>();
    for (const placement of plan) {
      const { file, target, there, home } = placement;
      if (!there) {
        const to = await freeName(target, taken, vacated);
        taken.add(nameKey(to));
        const copy: Step = { do: 'copy', source: file.path, size: file.size, temp: path.join(path.dirname(to), tempName()), to, within: home.root.path, ...(isShared(file) ? { link: true } : {}) };
        const write = tagged.get(file.path);
        steps.push(write ? { do: 'move', from: copy.temp, to, within: copy.within } : copy);
        if (write) {
          writing.push(async () => {
            const info = await write(copy.temp).catch((error: unknown) => {
              if (!(error instanceof Unusual)) throw new StepFailed(copy, error);
              untagged.add(file.path);
              throw error;
            });
            written.set(placement, info);
          });
        }
        places.set(placement, to);
      } else places.set(placement, there);
    }
    const settle = async () => {
      const placed: Placed[] = [];
      for (const [placement, at] of places) {
        const info = written.get(placement) ?? placement.file.info;
        placed.push({ placement: { ...placement, file: { ...placement.file, info } }, ...(await foundFile(at)) });
      }
      return () => this.record(placed, download);
    };
    const make = async () => {
      for (const write of writing) await write();
    };
    try {
      return await this.changes.run(steps, settle, writing.length ? make : undefined);
    } catch (error) {
      if (!(error instanceof Unusual)) throw error;
      this.log.warn({ err: error }, 'Could not write tags to an imported file, so it is copied as it is');
      return this.carryOut(plan, download, isShared, untagged);
    }
  }

  /** What to write in a file. Read again, since the album can have another edition by now. */
  private known({ album, artist }: Home, track: MusicTrack | null) {
    return { album: this.db.select().from(musicAlbums).where(eq(musicAlbums.id, album.id)).get() ?? album, artist, tracks: tracksOf(this.db, album.id), track };
  }

  private record(placed: Placed[], download: FromDownload | null): Done | null {
    return this.db.transaction((tx) => {
      const ids = new Map<Placed, number>();
      const replacing = new Map<Placed, MusicFile>();
      for (const one of placed) {
        const { old } = one.placement;
        // A new file gets a new id even under the old name, so no browser plays the old one from its cache.
        if (old && !(isSame(old.path, one.path) && old.size === one.size && old.modifiedAt === one.modifiedAt)) replacing.set(one, old);
      }
      // All of them first: a new file can have the name another one had.
      for (const old of replacing.values()) tx.delete(musicFiles).where(eq(musicFiles.id, old.id)).run();
      for (const one of placed) {
        const { placement, path: at, size, modifiedAt } = one;
        const { file, quality, home } = placement;
        const { tags, ...sound } = file.info;
        const row = { artistId: home.artist.id, albumId: home.album.id, size, modifiedAt, ...sound, quality, tags: JSON.stringify(tags) };
        // A scan may have come across the new file a moment ago.
        const { id } = tx
          .insert(musicFiles)
          .values({ path: at, ...row })
          .onConflictDoUpdate({ target: musicFiles.path, set: row })
          .returning({ id: musicFiles.id })
          .get();
        ids.set(one, id);
        // It may have been on another track until now.
        tx.update(musicTracks).set({ fileId: null }).where(eq(musicTracks.fileId, id)).run();
        const replaced = replacing.get(one);
        if (!replaced) continue;
        tx.update(plays).set({ trackFileId: id, mimeType: mimeTypeFor({ path: at, codec: sound.codec }) }).where(eq(plays.trackFileId, replaced.id)).run();
      }
      for (const [{ placement, path: at }, fileId] of ids) {
        const { track, file, home } = placement;
        if (track) {
          const updated = tx.update(musicTracks).set({ fileId }).where(eq(musicTracks.id, track.id)).run();
          // The album was refreshed or removed meanwhile: go back rather than lose track of files.
          if (!updated.changes) throw new Blocked(['The album changed while it was being imported. Try again.']);
        }
        // Where a file happened to be before says nothing about where the artist's folder is.
        const top = isSame(at, file.path) ? [] : path.relative(home.root.path, at).split(path.sep);
        if (top.length > 2) {
          tx.update(musicArtists)
            .set({ path: path.join(home.root.path, top[0]!) })
            .where(and(eq(musicArtists.id, home.artist.id), isNull(musicArtists.path)))
            .run();
        }
      }
      if (!download) return null;
      const source = download.incoming.map(({ path: at, size, modifiedAt }) => ({ path: at, size, modifiedAt }));
      const done: Done = { path: download.remote, albumMbid: download.albumMbid, source, folder: path.dirname(placed[0]!.path), fileIds: [...ids.values()], upgraded: replacing.size > 0 };
      const others = (this.settings.get(DONE_KEY, doneSchema) ?? []).filter((d) => d.path !== download.remote);
      // The same connection, so this is saved together with the files or not at all.
      this.settings.set(DONE_KEY, [done, ...others].slice(0, MAX_DONE), { encrypted: false });
      return done;
    });
  }

  // Afterwards ----------------------------------------------------------------

  /** Covers, plays, and cleaning up. The music is in the library by now, so nothing here can fail the import. */
  private async finish(source: Source, done: Done, replaced: MusicFile[], shared: boolean, isOwn: boolean): Promise<void> {
    const attempt = async (failure: string, work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        this.log.warn({ err: error, download: source.path }, failure);
      }
    };
    await attempt('Could not link earlier plays', () => linkPlays(this.db));
    // Without a folder per job, this is the one with everybody's downloads: only the music that was imported may go.
    const isAlone = isOwn && !downloadFolders(this.settings).some((folder) => isSame(folder, source.folder) || isInside(folder, source.folder));
    if (!source.isFile && isAlone) await attempt('Could not bring a cover image along', () => bringCover(source.folder, done.folder));
    await attempt('Could not tidy up after replaced files', () => this.changes.tidy(replaced.map((file) => path.dirname(file.path))));
    if (shared) return;
    await attempt('Could not clean up a finished download', () => cleanUp({ ...source, isFile: source.isFile || !isAlone }, done.source));
  }

  /** After files from a folder a person pointed at: only those files are cleaned up, whatever else is there. */
  private async finishAssigned(files: Incoming[], replaced: MusicFile[]): Promise<void> {
    try {
      linkPlays(this.db);
      await this.changes.tidy(replaced.map((file) => path.dirname(file.path)));
      for (const file of files) await letGo(file);
    } catch (error) {
      this.log.warn({ err: error }, 'Could not tidy up after an import');
    }
  }
}

const replacedBy = (plan: Placement[]) => plan.map((p) => p.old).filter((old) => old !== null);
const asTagged = (incoming: Incoming[]) => incoming.map((file) => ({ path: file.path, tags: file.info.tags }));

/** Why these files may not be the album. Empty when they clearly are. */
function doubts({ incoming, tracks, pairs, album, artist, options, promised }: Job): string[] {
  if (!tracks.length) return ['MusicBrainz has no track list for this album, so the files cannot be checked.'];
  const reasons: string[] = [];
  const missing = tracks.length - pairs.length;
  if (missing) {
    const paired = new Set(pairs.map((p) => p.track));
    const names = tracks.filter((_, i) => !paired.has(i)).map((t) => t.title);
    reasons.push(`${missing} of the ${tracks.length} tracks ${missing === 1 ? 'is' : 'are'} missing: ${list(names)}.`);
  }
  const extra = incoming.length - pairs.length;
  // A bonus track or two is common, and is kept with the album.
  if (extra > Math.max(1, Math.floor(incoming.length / 4))) reasons.push(`${extra} of the ${incoming.length} files ${extra === 1 ? 'is' : 'are'} not on this album.`);

  const off = pairs.filter(({ file, track }) => {
    const [a, b] = [incoming[file]!.facts.durationMs, tracks[track]!.durationMs];
    return a !== null && b !== null && Math.abs(a - b) > FAR_OFF_MS;
  });
  if (off.length * 4 > pairs.length) reasons.push(`${off.length} of the tracks ${off.length === 1 ? 'has' : 'have'} a different length, so this may be another version.`);

  // Tags that name something else only matter when the tracks do not settle it.
  const sure = pairs.filter((p) => p.by !== 'position').length >= tracks.length * 0.8;
  const said = hintFor(asTagged(incoming), path.dirname(incoming[0]!.path));
  if (!sure && said.album && said.releaseGroupMbid !== album.mbid) {
    const sameAlbum = similarity(said.album, album.title) >= 0.6;
    const sameArtist = !said.artist || said.artist === 'Various Artists' || similarity(said.artist, artist.name) >= 0.6;
    if (!sameAlbum || !sameArtist) reasons.push(`The files say they are ${said.album}${said.artist ? ` by ${said.artist}` : ''}.`);
  }

  const worst = incoming.map((file) => file.info.quality).sort((a, b) => qualityRank(a, options) - qualityRank(b, options))[0]!;
  if (promised !== 'unknown' && worst !== 'unknown' && !options.qualities.includes(worst) && qualityRank(worst, options) < qualityRank(promised, options)) {
    reasons.push(`It was listed as ${QUALITY_NAMES[promised]}, but the files are ${QUALITY_NAMES[worst]}.`);
  }
  return reasons;
}

/** With `force`, files that matched nothing go on the remaining tracks by number, or in order when the counts agree. */
function fillInOrder(files: Incoming[], tracks: MusicTrack[], pairs: Pair[]): Pair[] {
  const usedFiles = new Set(pairs.map((p) => p.file));
  const usedTracks = new Set(pairs.map((p) => p.track));
  const out = [...pairs];
  const take = (file: number, track: number) => {
    usedFiles.add(file);
    usedTracks.add(track);
    out.push({ file, track, by: 'position' });
  };
  const media = new Set(tracks.map((t) => t.medium)).size;
  files.forEach(({ facts }, f) => {
    if (usedFiles.has(f) || facts.track === null) return;
    const t = tracks.findIndex((track, i) => !usedTracks.has(i) && track.position === facts.track && (media === 1 || track.medium === facts.disc));
    if (t !== -1) take(f, t);
  });
  const restFiles = files.map((_, i) => i).filter((i) => !usedFiles.has(i));
  const restTracks = tracks.map((_, i) => i).filter((i) => !usedTracks.has(i));
  if (restFiles.length === restTracks.length) restFiles.forEach((f, i) => take(f, restTracks[i]!));
  return out;
}

async function bringCover(from: string, to: string): Promise<void> {
  await clearTemps(to);
  const isImage = (name: string) => IMAGE.test(name) && !name.startsWith('._');
  const images = (await walk(from, { wanted: isImage })).files.filter((image) => image.size > 0 && image.size <= MAX_COVER_BYTES);
  const named = images.filter((image) => COVER_NAME.test(path.basename(image.path)));
  // Without a telling name, only a single image is surely the cover.
  const cover = named.sort((a, b) => b.size - a.size)[0] ?? (images.length === 1 ? images[0] : undefined);
  if (!cover) return;
  const there = (await walk(to, { wanted: isImage })).files;
  if (there.some((image) => isSame(path.dirname(image.path), to) && COVER_NAME.test(path.basename(image.path)))) return;
  const temp = await copyToTemp(cover.path, to, cover.size);
  try {
    await renameFree(temp, path.join(to, `cover${path.extname(cover.path).toLowerCase()}`));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Removes the download: the music that was read, and the small files that come
 * with downloads. Anything else, or anything new, stays with its folder. The
 * walk follows no links, so nothing outside the download can be reached.
 */
async function cleanUp(source: Source, imported: FoundFile[]): Promise<void> {
  for (const file of imported) await letGo(file);
  if (source.isFile) return;
  const left = await walk(source.folder);
  // Music that is still here was not part of this import, so its companions stay too.
  if (left.files.some((file) => isAudio(path.basename(file.path)))) return;
  for (const file of left.files) if (LEFTOVER.test(path.basename(file.path))) await unlink(file.path);
  for (const folder of left.folders.reverse()) await removeIfEmpty(folder);
  await removeIfEmpty(source.folder);
}

/** Removes a file whose copy is in the library, unless it changed since it was copied. */
async function letGo(file: FoundFile): Promise<void> {
  const now = await lstat(file.path).catch(() => null);
  if (now?.isFile() && now.size === file.size && Math.trunc(now.mtimeMs) === file.modifiedAt) await unlink(file.path);
}

const fingerprint = (file: FoundFile) => `${file.path}\n${file.size}\n${file.modifiedAt}`;

async function foundFile(file: string): Promise<FoundFile> {
  const info = await lstat(file);
  return { path: file, size: info.size, modifiedAt: Math.trunc(info.mtimeMs) };
}

async function isEmpty(folder: string): Promise<boolean> {
  const dir = await opendir(folder);
  try {
    return (await dir.read()) === null;
  } finally {
    await dir.close();
  }
}

function list(names: string[]): string {
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')}, and ${names.length - 3} more`;
}

/** What went wrong with files, for the person who asked. Everything is back as it was by then. */
export function plainReason(error: unknown): string {
  if (error instanceof StepFailed) {
    if (error.cause instanceof IncompleteCopy) return `${error.cause.message}. Nothing was changed.`;
    if (error.step.do === 'copy') return `The files could not be copied into the library. ${error.message}`;
    const recycled = error.step.to.split(path.sep).includes(RECYCLE_FOLDER);
    return recycled
      ? `${path.basename(error.step.from)} could not be moved to the recycle folder ${error.step.within}, so nothing was changed. ${error.message}`
      : `${path.basename(error.step.from)} could not be moved to ${error.step.to}, so nothing was changed. ${error.message}`;
  }
  return errorCode(error) ? `The files could not be read. ${reasonFor(error)}` : 'Something went wrong. Nothing was changed. Check the server logs.';
}
