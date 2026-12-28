import type { LibraryOptions, PathMap, ReleaseQuality } from '@offbeat/shared';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { constants } from 'node:fs';
import { access, lstat, opendir, realpath, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { musicArtists, musicFiles, musicTracks, plays } from '../db/schema.js';
import { mimeTypeFor } from '../library/music-files.js';
import type { SettingsStore } from '../settings/store.js';
import { type Editions, fitEdition } from './albums.js';
import type { ImportResult, Metadata, MusicAlbum, MusicArtist, MusicFile, MusicTrack } from './contracts.js';
import { hintFor } from './groups.js';
import { linkPlays } from './link-plays.js';
import { type Pair, matchTracks } from './match.js';
import { IncompleteCopy, clearTemps, copyToTemp, exists, findCopy, makeFolder, moveFile, removeIfEmpty, renameFree, sameContent } from './moves.js';
import { renderName } from './naming.js';
import { loadLibraryOptions } from './options.js';
import { errorCode, isInside, isSame, mapPath, overlaps, reasonFor } from './paths.js';
import { optionsForArtist } from './profiles.js';
import { QUALITY_NAMES, asQuality, qualityRank } from './quality.js';
import { type RootFolder, type RootFolders, freeBytes, isSystemFolder, resolved } from './root-folders.js';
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

/** Something a person has to fix or decide. Nothing in the library was changed. */
class Blocked extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(' '));
  }
}

interface Incoming extends FoundFile {
  info: AudioInfo;
  facts: FileFacts;
}

/** Where the finished download is, with links resolved. */
interface Source {
  path: string;
  folder: string;
  isFile: boolean;
}

/** One file to put in the library. */
interface Placement {
  file: Incoming;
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

type Undo = (() => Promise<unknown>)[];

export interface ImportInput {
  path: string;
  /** Where the download client's folder is for Offbeat, when the two see it at different paths. */
  pathMap?: PathMap | null;
  albumMbid: string;
  quality: ReleaseQuality;
  force?: boolean;
}

/**
 * Brings finished downloads into the library. Everything is copied and checked
 * first; only then do names change, each step with its way back, so a failure
 * at any point leaves the library as it was and the download where it is. When
 * Offbeat is stopped halfway, importing the same download again finishes the job.
 */
export class Importer {
  /** One import at a time, so two cannot touch the same album. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly metadata: Metadata,
    private readonly folders: RootFolders,
    private readonly log: FastifyBaseLogger,
    private readonly editions?: Editions,
  ) {}

  import(input: ImportInput): Promise<ImportResult> {
    return this.oneAtATime(async () => {
      try {
        return await this.run(input);
      } catch (error) {
        if (error instanceof Blocked) return { status: 'blocked', reasons: error.reasons };
        this.log.warn({ err: error, album: input.albumMbid }, 'Could not import a download');
        return { status: 'blocked', reasons: [plainReason(error)] };
      }
    });
  }

  /** Takes files out of the library, into the recycle folder. Either all of them go, or none do. */
  recycle(fileIds: number[]): Promise<void> {
    return this.oneAtATime(async () => {
      if (!fileIds.length) return;
      const files = this.db.select().from(musicFiles).where(inArray(musicFiles.id, fileIds)).all();
      const undo: Undo = [];
      try {
        for (const file of files) await this.toRecycle(file, undo);
        this.db.transaction((tx) => {
          tx.update(plays).set({ trackFileId: 0 }).where(inArray(plays.trackFileId, fileIds)).run();
          tx.delete(musicFiles).where(inArray(musicFiles.id, fileIds)).run();
        });
      } catch (error) {
        await this.takeBack(undo);
        throw error;
      }
      await this.tidy(files);
    });
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.then(work);
    this.last = next.catch(() => undefined);
    return next;
  }

  private async run({ path: remote, pathMap = null, albumMbid, quality, force = false }: ImportInput): Promise<ImportResult> {
    const before = await this.finishEarlier(remote, albumMbid, pathMap);
    if (before) return before;
    const source = await this.find(remote, pathMap);
    const incoming = await this.readDownload(source);
    let found: { album: MusicAlbum; tracks: MusicTrack[] };
    try {
      found = await this.metadata.ensureAlbum(albumMbid);
    } catch (error) {
      this.log.warn({ err: error, album: albumMbid }, 'Could not load an album to import');
      throw new Blocked(['The album could not be loaded from MusicBrainz. Try again in a while.']);
    }
    const { album } = found;
    const artist = this.db.select().from(musicArtists).where(eq(musicArtists.id, album.artistId)).get();
    if (!artist) throw new Blocked(['The artist is no longer in the library.']);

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
      const plan = await this.plan(job, root);
      if (!plan.length) throw new Blocked(['What the library has is already as good as this download.']);
      const note = await this.carryOut(plan, job, root, remote);
      done = true;
      await this.finish(source, note, plan.map((p) => p.old).filter((old) => old !== null));
      return { status: 'imported', files: plan.length, upgraded: note.upgraded };
    } finally {
      if (!done) {
        await edition.undo().catch((error: unknown) => this.log.warn({ err: error, album: albumMbid }, 'Could not go back to the previous edition'));
      }
    }
  }

  /** The answer for a download that is in the library already, after finishing what was left to do. Null for a new one. */
  private async finishEarlier(remote: string, albumMbid: string, mapping: PathMap | null): Promise<ImportResult | null> {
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
      await this.finish(source, done, []);
    }
    return { status: 'imported', files: done.fileIds.length, upgraded: done.upgraded };
  }

  // The download --------------------------------------------------------------

  /** Where Offbeat sees the download, once it is known to be a safe place to read and clean up. */
  private async find(remote: string, mapping: PathMap | null): Promise<Source> {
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
  private async plan({ incoming, album, artist, tracks, pairs, options, promised, force }: Job, root: RootFolder): Promise<Placement[]> {
    const linkedIds = tracks.map((t) => t.fileId).filter((id) => id !== null);
    const linked = new Map(
      (linkedIds.length ? this.db.select().from(musicFiles).where(inArray(musicFiles.id, linkedIds)).all() : []).map((file) => [file.id, file]),
    );
    const discs = new Set(tracks.map((t) => t.medium)).size > 1;
    const paired = new Map(pairs.map((pair) => [pair.file, tracks[pair.track]!]));
    const year = Number(/^\d{4}/.exec(album.releaseDate ?? '')?.[0] ?? 0) || null;
    // Stay with the folder the artist already has, whatever it is called.
    const artistFolder = options.naming.split('/')[0]!.trim() === '{artist}' ? this.artistFolder(artist, root) : null;
    const out: Placement[] = [];
    for (const [i, file] of incoming.entries()) {
      const track = paired.get(i) ?? null;
      const old = track?.fileId ? (linked.get(track.fileId) ?? null) : null;
      const quality = file.info.quality === 'unknown' ? promised : file.info.quality;
      if (old && (await sameContent(file.path, old.path))) {
        out.push({ file, track, old, target: old.path, there: old.path, quality });
        continue;
      }
      if (old && !force && qualityRank(quality, options) <= qualityRank(asQuality(old.quality), options)) continue;
      const segments = renderName(
        options.naming,
        {
          artist: artist.name,
          album: album.title,
          year,
          disc: discs ? (track?.medium ?? file.facts.disc) : null,
          track: track?.position ?? file.facts.track,
          title: track?.title ?? file.facts.title ?? path.parse(file.path).name,
          quality,
        },
        path.extname(file.path),
      );
      if (artistFolder && segments.length > 1) segments[0] = artistFolder;
      const target = path.join(root.path, ...segments);
      if (!isInside(target, root.path)) throw new Blocked([`${segments.join('/')} is outside the music folder.`]);
      out.push({ file, track, old, target, there: await findCopy(file.path, target), quality });
    }
    // Extra files alone, with every track kept as it is, are not an upgrade.
    return force || out.some((p) => p.track) ? out : [];
  }

  /** The name of the folder in `root` that holds this artist, when there is exactly one and it is theirs alone. */
  private artistFolder(artist: MusicArtist, root: RootFolder): string | null {
    if (artist.path && isInside(artist.path, root.path) && isSame(path.dirname(artist.path), root.path)) return path.basename(artist.path);
    const top = (file: string) => {
      const parts = path.relative(root.path, file).split(path.sep);
      return parts.length > 2 ? parts[0]! : null;
    };
    const inRoot = this.db
      .select({ path: musicFiles.path, artistId: musicFiles.artistId })
      .from(musicFiles)
      .all()
      .filter((file) => isInside(file.path, root.path));
    const theirs = new Set(inRoot.filter((file) => file.artistId === artist.id).map((file) => top(file.path)));
    const [only] = theirs;
    if (theirs.size !== 1 || !only) return null;
    return inRoot.some((file) => file.artistId !== null && file.artistId !== artist.id && top(file.path) === only) ? null : only;
  }

  /** Copies everything, then swaps it in. Undoes every step when one fails. */
  private async carryOut(plan: Placement[], job: Job, root: RootFolder, remote: string): Promise<Done> {
    const undo: Undo = [];
    try {
      const realRoot = await realpath(root.path);
      const temps = new Map<Placement, string>();
      for (const folder of new Set(plan.map((p) => path.dirname(p.target)))) await clearTemps(folder);
      for (const placement of plan) {
        const { file, target } = placement;
        if (placement.there) continue;
        const folder = path.dirname(target);
        const made = await makeFolder(folder);
        undo.push(async () => {
          for (const dir of made) await removeIfEmpty(dir);
        });
        // A link among the library's folders must not send music somewhere else.
        const real = await realpath(folder);
        if (!isInside(real, realRoot) && !isSame(real, realRoot)) throw new Blocked([`${folder} leads outside the music folder ${root.path}.`]);
        const temp = await copyToTemp(file.path, folder, file.size);
        temps.set(placement, temp);
        undo.push(() => rm(temp, { force: true }));
      }

      const placed: Placed[] = [];
      for (const placement of plan) {
        const { old, there, target } = placement;
        if (old && !(there && isSame(old.path, there))) await this.toRecycle(old, undo);
        let at = there;
        if (!at) {
          const name = await renameFree(temps.get(placement)!, target);
          undo.push(() => rm(name, { force: true }));
          at = name;
        }
        placed.push({ placement, ...(await foundFile(at)) });
      }
      return this.record(placed, job, root, remote);
    } catch (error) {
      await this.takeBack(undo);
      throw error;
    }
  }

  private record(placed: Placed[], { album, artist, incoming }: Job, root: RootFolder, remote: string): Done {
    return this.db.transaction((tx) => {
      const fileIds: number[] = [];
      let upgraded = false;
      for (const { placement, path: at, size, modifiedAt } of placed) {
        const { file, track, old, quality } = placement;
        const { tags, ...sound } = file.info;
        const row = { artistId: artist.id, albumId: album.id, size, modifiedAt, ...sound, quality, tags: JSON.stringify(tags) };
        // A new file gets a new id even under the old name, so no browser plays the old one from its cache.
        const replaced = old && !(isSame(old.path, at) && old.size === size && old.modifiedAt === modifiedAt) ? old : null;
        if (replaced) tx.delete(musicFiles).where(eq(musicFiles.id, replaced.id)).run();
        // A scan may have come across the new file a moment ago.
        const { id } = tx
          .insert(musicFiles)
          .values({ path: at, ...row })
          .onConflictDoUpdate({ target: musicFiles.path, set: row })
          .returning({ id: musicFiles.id })
          .get();
        fileIds.push(id);
        if (replaced) {
          upgraded = true;
          tx.update(plays).set({ trackFileId: id, mimeType: mimeTypeFor({ path: at, codec: sound.codec }) }).where(eq(plays.trackFileId, replaced.id)).run();
        }
        if (track) {
          const updated = tx.update(musicTracks).set({ fileId: id }).where(eq(musicTracks.id, track.id)).run();
          // The album was refreshed or removed meanwhile: go back rather than lose track of files.
          if (!updated.changes) throw new Blocked(['The album changed while it was being imported. Try again.']);
        }
      }
      if (!artist.path) {
        const top = path.relative(root.path, placed[0]!.path).split(path.sep);
        if (top.length > 2) tx.update(musicArtists).set({ path: path.join(root.path, top[0]!) }).where(eq(musicArtists.id, artist.id)).run();
      }
      const source = incoming.map(({ path: at, size, modifiedAt }) => ({ path: at, size, modifiedAt }));
      const done: Done = { path: remote, albumMbid: album.mbid, source, folder: path.dirname(placed[0]!.path), fileIds, upgraded };
      const others = (this.settings.get(DONE_KEY, doneSchema) ?? []).filter((d) => d.path !== remote);
      // The same connection, so this is saved together with the files or not at all.
      this.settings.set(DONE_KEY, [done, ...others].slice(0, MAX_DONE), { encrypted: false });
      return done;
    });
  }

  /** Moves a library file to the recycle folder, noting how to bring it back. A file that is already gone is fine. */
  private async toRecycle(file: MusicFile, undo: Undo): Promise<void> {
    const root = this.folders.list().find((folder) => isInside(file.path, folder.path));
    if (!root) throw new Blocked([`${file.path} is not in a music folder, so it was left alone.`]);
    if (!(await exists(file.path))) return;
    const recycle = loadLibraryOptions(this.settings).recycleFolder ?? path.join(root.path, RECYCLE_FOLDER);
    const day = new Date().toISOString().slice(0, 10);
    let moved: string;
    try {
      moved = await moveFile(file.path, path.join(recycle, day, path.relative(root.path, file.path)));
    } catch (error) {
      throw new Blocked([`The current file could not be moved to the recycle folder ${recycle}, so nothing was replaced. ${reasonFor(error)}`]);
    }
    undo.push(async () => {
      const back = await moveFile(moved, file.path);
      if (!isSame(back, file.path)) throw new Error(`Restored as ${back}`);
    });
  }

  private async takeBack(undo: Undo): Promise<void> {
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (error) {
        // The file still exists in the recycle folder; say so loudly instead of stopping halfway.
        this.log.error({ err: error }, 'Could not undo part of a failed import. Look in the recycle folder for the original files.');
      }
    }
  }

  // Afterwards ----------------------------------------------------------------

  /** Covers, plays, and cleaning up. The music is in the library by now, so nothing here can fail the import. */
  private async finish(source: Source, done: Done, replaced: MusicFile[]): Promise<void> {
    const attempt = async (failure: string, work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        this.log.warn({ err: error, download: source.path }, failure);
      }
    };
    await attempt('Could not link earlier plays', () => linkPlays(this.db));
    if (!source.isFile) await attempt('Could not bring a cover image along', () => bringCover(source.folder, done.folder));
    await attempt('Could not tidy up after replaced files', () => this.tidy(replaced));
    await attempt('Could not clean up a finished download', () => cleanUp(source, done.source));
  }

  /** Folders that recycling left empty. */
  private async tidy(files: MusicFile[]): Promise<void> {
    const roots = this.folders.list();
    for (const folder of new Set(files.map((file) => path.dirname(file.path)))) {
      if (roots.some((root) => isInside(folder, root.path))) await removeIfEmpty(folder);
    }
  }
}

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
  for (const file of imported) {
    // Changed since it was copied: not the file that was imported.
    const now = await lstat(file.path).catch(() => null);
    if (now?.isFile() && now.size === file.size && Math.trunc(now.mtimeMs) === file.modifiedAt) await unlink(file.path);
  }
  if (source.isFile) return;
  const left = await walk(source.folder);
  // Music that is still here was not part of this import, so its companions stay too.
  if (left.files.some((file) => isAudio(path.basename(file.path)))) return;
  for (const file of left.files) if (LEFTOVER.test(path.basename(file.path))) await unlink(file.path);
  for (const folder of left.folders.reverse()) await removeIfEmpty(folder);
  await removeIfEmpty(source.folder);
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

function plainReason(error: unknown): string {
  if (error instanceof IncompleteCopy) return `${error.message}. Nothing was changed.`;
  return errorCode(error) ? `The files could not be copied into the library. ${reasonFor(error)}` : 'Something went wrong while importing. Nothing was changed. Check the server logs.';
}
