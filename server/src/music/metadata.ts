import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { SHOWN_TYPES, releaseType } from '../catalog/releases.js';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicTracks } from '../db/schema.js';
import { SEE_LOG, recordJob } from '../library/jobs.js';
import { VARIOUS_ARTISTS } from '../discovery/engine.js';
import { pickGenres } from '../discovery/genres.js';
import {
  type MbArtist,
  type MbRelease,
  type MbReleaseGroup,
  type MusicBrainzClient,
  MusicBrainzError,
  MusicBrainzNotFound,
} from '../integrations/musicbrainz/client.js';
import { editionTrackCount } from '../integrations/musicbrainz/editions.js';
import { type ArtistInfo, within } from '../library/artist-info.js';
import { albumType } from '../library/library.js';
import type { Metadata, MusicAlbum, MusicArtist, MusicTrack } from './contracts.js';
import { type AlbumHint, type Match, SURE_SCORE, matchGroup, plainTitle } from './identify.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** How old an artist's details get before a refresh, when monitored and when not. */
const MONITORED_FOR_MS = DAY;
const UNMONITORED_FOR_MS = 7 * DAY;
/** How often to look for artists due a refresh, and how long after start the first time. */
const REFRESH_EVERY_MS = 10 * 60 * 1000;
const FIRST_REFRESH_MS = 60 * 1000;
/** Longest an add waits for a photo and biography; later ones are saved when they arrive. */
const EXTRAS_WAIT_MS = 1500;
/** identify(): most albums of one name told apart by their track counts, a request each. */
const COMPARED = 6;

/** MusicBrainz's stand-ins ([unknown], [traditional], and so on), whose "discographies" are endless and mean nothing. */
export const STAND_INS: ReadonlySet<string> = new Set([
  VARIOUS_ARTISTS,
  '125ec42a-7229-4250-afc5-e057484327fe',
  'eec63d3c-3b81-4ad4-b1e4-7c147d4d2b61',
  'f731ccc4-e22a-43af-a747-64213329e088',
  '9be7f096-97ec-4615-8957-8d40b5dcbc41',
  '33cf029c-63b0-41a0-9855-be2a3665fb3b',
]);

export type MonitorAlbums = Parameters<Metadata['ensureArtist']>[1];

export interface Urgency {
  /** Someone is waiting for this, so its requests go before refreshes and scans. */
  interactive?: boolean;
}

export interface MusicMetadataOptions {
  /** False keeps the refresh schedule off (tests). */
  autoStart?: boolean;
  refreshEveryMs?: number;
  firstRefreshMs?: number;
}

export interface AlbumEdition {
  releaseMbid: string;
  tracks: { title: string; medium: number; position: number; durationMs: number | null; recordingMbid: string | null }[];
}

interface Candidate extends Match {
  releaseGroupMbid: string;
  /** How many releases it has: the better known of two equal matches has more. */
  editions: number;
  /** How the number of tracks asked for compares to its editions. */
  tracks: 'same' | 'part' | 'too many' | 'unknown';
}

/** Whether year and track count clearly favor `a` of two albums with the same name, or else what kind of release they are. */
function fitsBetter(a: Candidate, b: Candidate): boolean {
  const count = { same: 2, part: 1, unknown: 1, 'too many': 0 };
  const year = Number(a.sameYear) - Number(b.sameYear);
  const tracks = count[a.tracks] - count[b.tracks];
  if (year < 0 || tracks < 0) return false;
  return year + tracks > 0 || (a.usual && !b.usual);
}

/** Artists, albums, and track lists from MusicBrainz, kept in the database and refreshed on a schedule. */
export class MusicMetadata implements Metadata {
  onNewAlbums: ((albumIds: number[]) => void) | null = null;
  /** One run at a time per artist and album, shared by everyone who asks. */
  private readonly running = new Map<string, Promise<unknown>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;

  constructor(
    private readonly db: Db,
    private readonly musicbrainz: MusicBrainzClient,
    private readonly info: ArtistInfo,
    private readonly log: FastifyBaseLogger,
    private readonly options: MusicMetadataOptions = {},
  ) {}

  start() {
    if (this.options.autoStart === false || !this.stopped) return;
    this.stopped = false;
    this.schedule(this.options.firstRefreshMs ?? FIRST_REFRESH_MS);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // Adding -------------------------------------------------------------------

  async ensureArtist(mbid: string, monitor: MonitorAlbums, { interactive = false }: Urgency = {}): Promise<MusicArtist> {
    return this.artistRow(mbid) ?? this.share(`artist:${mbid}`, () => this.createArtist(mbid, monitor, interactive));
  }

  async ensureAlbum(releaseGroupMbid: string, { interactive = false }: Urgency = {}): Promise<{ album: MusicAlbum; tracks: MusicTrack[] }> {
    const album = this.albumRow(releaseGroupMbid);
    if (album?.releaseMbid) return { album, tracks: this.tracksOf(album.id) };
    return this.share(`album:${releaseGroupMbid}`, () => this.loadAlbum(releaseGroupMbid, interactive));
  }

  async useRelease(albumId: number, releaseMbid: string): Promise<MusicTrack[]> {
    const album = this.db.select().from(musicAlbums).where(eq(musicAlbums.id, albumId)).get();
    if (!album) throw new Error('That album is not in the library');
    if (album.releaseMbid === releaseMbid) return this.tracksOf(albumId);
    const release = await this.musicbrainz.background.release(releaseMbid);
    if (release.releaseGroupMbid && release.releaseGroupMbid !== album.mbid) throw new MusicBrainzNotFound('That release belongs to another album');
    if (!release.tracks.length) throw new MusicBrainzNotFound('MusicBrainz has no track list for that release');
    return this.writeTracks(albumId, release);
  }

  /** Applies a monitoring choice to an artist and the albums it has now. */
  monitor(artistId: number, choice: MonitorAlbums) {
    const albums = this.db.select().from(musicAlbums).where(eq(musicAlbums.artistId, artistId)).all().filter((a) => SHOWN_TYPES.has(albumType(a)));
    let wanted: MusicAlbum[] = [];
    if (choice === 'all') wanted = albums;
    if (choice === 'latest') {
      const today = new Date().toISOString().slice(0, 10);
      const released = albums.filter((a) => a.releaseDate && a.releaseDate <= today);
      const studio = released.filter((a) => albumType(a) === 'Album');
      wanted = (studio.length ? studio : released).sort((a, b) => b.releaseDate!.localeCompare(a.releaseDate!)).slice(0, 1);
    }
    this.db.transaction((tx) => {
      tx.update(musicArtists).set({ monitored: choice !== 'none', monitorNew: true }).where(eq(musicArtists.id, artistId)).run();
      for (const ids of chunks(wanted.map((a) => a.id))) tx.update(musicAlbums).set({ monitored: true }).where(inArray(musicAlbums.id, ids)).run();
    });
  }

  private async createArtist(mbid: string, monitor: MonitorAlbums, interactive: boolean): Promise<MusicArtist> {
    const musicbrainz = interactive ? this.musicbrainz : this.musicbrainz.background;
    const details = await musicbrainz.artist(mbid);
    // MusicBrainz answers for a merged artist with the one it became.
    const merged = this.artistRow(details.mbid);
    if (merged) return merged;
    const groups = STAND_INS.has(details.mbid) ? [] : await musicbrainz.releaseGroups(details.mbid);

    const artistId = this.db.transaction((tx) => {
      const values = { mbid: details.mbid, ...described(details), monitored: false, refreshedAt: new Date() };
      const { id } = tx.insert(musicArtists).values(values).returning({ id: musicArtists.id }).get();
      this.storeAlbums(id, details.mbid, groups, false);
      this.monitor(id, monitor);
      return id;
    });
    this.log.info({ mbid: details.mbid, albums: groups.length, monitor }, 'Artist added to the library');

    const extras = this.addExtras(artistId, details);
    if (interactive) await within(EXTRAS_WAIT_MS, extras);
    return this.artistRow(details.mbid)!;
  }

  private async loadAlbum(releaseGroupMbid: string, interactive: boolean) {
    const musicbrainz = interactive ? this.musicbrainz : this.musicbrainz.background;
    let album = this.albumRow(releaseGroupMbid);
    if (!album) {
      const group = await musicbrainz.releaseGroup(releaseGroupMbid);
      const credit = group['artist-credit']?.[0]?.artist;
      if (!credit) throw new MusicBrainzNotFound('That release has no artist on MusicBrainz');
      const artist = await this.ensureArtist(credit.id, 'none', { interactive });
      // Usually there now, with the artist's other albums; not when it only has unofficial releases.
      this.db
        .insert(musicAlbums)
        .values({ artistId: artist.id, mbid: group.id, ...describedAlbum(group), monitored: false })
        .onConflictDoNothing()
        .run();
      album = this.albumRow(group.id)!;
    }
    if (!album.releaseMbid) {
      const release = await musicbrainz.mainRelease(album.mbid);
      if (release?.tracks.length) this.writeTracks(album.id, release);
    }
    return { album: this.albumRow(album.mbid)!, tracks: this.tracksOf(album.id) };
  }

  /**
   * Replaces an album's track list. Files stay with their track: the same
   * recording, or else the same place on the album.
   */
  private writeTracks(albumId: number, release: MbRelease): MusicTrack[] {
    return this.db.transaction((tx) => {
      const linked = this.tracksOf(albumId).filter((t) => t.fileId !== null);
      const fileFor = new Map<number, number>();
      const place = (same: (old: MusicTrack, track: MbRelease['tracks'][number]) => boolean) => {
        for (const old of [...linked]) {
          const index = release.tracks.findIndex((track, i) => !fileFor.has(i) && same(old, track));
          if (index < 0) continue;
          fileFor.set(index, old.fileId!);
          linked.splice(linked.indexOf(old), 1);
        }
      };
      place((old, track) => old.recordingMbid !== null && old.recordingMbid === track.recordingMbid);
      place((old, track) => old.medium === track.medium && old.position === track.position);

      tx.delete(musicTracks).where(eq(musicTracks.albumId, albumId)).run();
      const rows = release.tracks.map((track, i) => ({ ...track, albumId, fileId: fileFor.get(i) ?? null }));
      for (const some of chunks(rows)) tx.insert(musicTracks).values(some).run();
      tx.update(musicAlbums).set({ releaseMbid: release.mbid }).where(eq(musicAlbums.id, albumId)).run();
      return this.tracksOf(albumId);
    });
  }

  // Identifying --------------------------------------------------------------

  /**
   * Scores are 0 to 100, best first. SURE_SCORE and up means both names are
   * right and no other album fits as well, so at most one reaches it. Albums
   * of one name (self-titled ones, an album and its title track's single) are
   * told apart by year and track count; when those do not settle it, none is
   * sure.
   */
  async identify(hint: AlbumHint): Promise<{ releaseGroupMbid: string; score: number }[]> {
    const artist = /^(va|various( artists?)?)$/i.test(hint.artist.trim()) ? 'Various Artists' : hint.artist.trim();
    const title = plainTitle(hint.album);
    if (!artist || !title) return [];
    const musicbrainz = this.musicbrainz.background;
    const found = new Map<string, Candidate>();
    for (const exact of [true, false]) {
      for (const group of await musicbrainz.findReleaseGroups(artist, title, { exact })) {
        const match = matchGroup({ ...hint, artist }, group);
        if (match) found.set(group.id, { ...match, releaseGroupMbid: group.id, editions: group.count ?? 0, tracks: 'unknown' });
      }
      // The words in any order only help when the names as written found nothing.
      if ([...found.values()].some((c) => c.named)) break;
    }
    const best = () => [...found.values()].sort((a, b) => b.score - a.score || b.editions - a.editions);

    const named = best().filter((c) => c.named);
    if (hint.trackCount && named.length > 1) {
      for (const candidate of named.slice(0, COMPARED)) {
        const counts = (await musicbrainz.editions(candidate.releaseGroupMbid)).map(editionTrackCount).filter(Boolean);
        if (!counts.length) continue;
        candidate.tracks = counts.includes(hint.trackCount) ? 'same' : hint.trackCount < Math.max(...counts) ? 'part' : 'too many';
        candidate.score -= { same: 0, part: 8, 'too many': 25 }[candidate.tracks];
      }
    }
    const ranked = best();
    ranked.forEach((candidate, i) => {
      const sure = i === 0 && named.every((rival) => rival === candidate || fitsBetter(candidate, rival));
      if (!sure) candidate.score = Math.min(candidate.score, SURE_SCORE - 1);
    });
    return ranked.map(({ releaseGroupMbid, score }) => ({ releaseGroupMbid, score }));
  }

  /** The editions of an album with their track lists, official ones first: for finding which one some files are. */
  async editions(releaseGroupMbid: string): Promise<AlbumEdition[]> {
    const editions = await this.musicbrainz.background.editionsWithTracks(releaseGroupMbid);
    return editions.map((edition) => ({
      releaseMbid: edition.mbid,
      tracks: edition.tracks.map(({ title, medium, position, durationMs, recordingMbid }) => ({ title, medium, position, durationMs, recordingMbid })),
    }));
  }

  // Refreshing ---------------------------------------------------------------

  /** Brings one artist up to date: details, new and changed albums, photo, and biography. */
  async refreshArtist(artist: MusicArtist): Promise<void> {
    const musicbrainz = this.musicbrainz.background;
    const details = await musicbrainz.artist(artist.mbid);
    const groups = STAND_INS.has(artist.mbid) ? [] : await musicbrainz.releaseGroups(artist.mbid, { maxAgeMs: MONITORED_FOR_MS / 2 });
    const added = this.db.transaction((tx) => {
      // Read again: monitoring can change while MusicBrainz answers.
      const now = this.artistRow(artist.mbid);
      if (!now) return [];
      tx.update(musicArtists).set({ ...described(details), refreshedAt: new Date() }).where(eq(musicArtists.id, artist.id)).run();
      return this.storeAlbums(artist.id, artist.mbid, groups, now.monitored && now.monitorNew);
    });
    await this.addExtras(artist.id, details);
    if (added.length) {
      this.log.info({ mbid: artist.mbid, albums: added.length }, 'New albums by a monitored artist');
      this.onNewAlbums?.(added);
    }
  }

  /** Refreshes every artist that is due, one after another, until done or stopped. Answers with what went wrong, if anything. */
  async refreshDue(): Promise<string | null> {
    let problem: string | null = null;
    const before = (ms: number) => or(isNull(musicArtists.refreshedAt), lt(musicArtists.refreshedAt, new Date(Date.now() - ms)));
    const due = this.db
      .select()
      .from(musicArtists)
      .where(or(and(eq(musicArtists.monitored, true), before(MONITORED_FOR_MS)), before(UNMONITORED_FOR_MS)))
      .orderBy(asc(musicArtists.refreshedAt))
      .all();
    for (const artist of due) {
      if (this.stopped) return null;
      try {
        await this.refreshArtist(artist);
      } catch (error) {
        if (this.stopped) return null;
        this.log.warn({ err: error, mbid: artist.mbid }, 'Could not refresh an artist');
        // Gone from MusicBrainz: ask again when the next refresh is due, not every few minutes.
        if (error instanceof MusicBrainzNotFound) this.db.update(musicArtists).set({ refreshedAt: new Date() }).where(eq(musicArtists.id, artist.id)).run();
        // MusicBrainz is having trouble, so the rest can wait for the next round.
        else if (error instanceof MusicBrainzError) return 'MusicBrainz did not answer properly. Offbeat tries again in a few minutes.';
        else problem = 'Some artists could not be brought up to date. The server log says more.';
      }
    }
    return problem;
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.refreshDue()
        .then((problem) => {
          if (!this.stopped) recordJob(this.db, 'metadata', problem);
        })
        .catch((error: unknown) => {
          this.log.warn({ err: error }, 'Library refresh failed');
          if (!this.stopped) recordJob(this.db, 'metadata', SEE_LOG);
        })
        .finally(() => this.schedule(this.options.refreshEveryMs ?? REFRESH_EVERY_MS));
    }, delayMs);
    this.timer.unref();
  }

  /**
   * Adds and updates an artist's albums, and returns the ids of new monitored
   * ones. Albums credited to someone else first belong to that artist.
   */
  private storeAlbums(artistId: number, artistMbid: string, groups: MbReleaseGroup[], monitorNew: boolean): number[] {
    const own = groups.filter((g) => (g['artist-credit']?.[0]?.artist.id ?? artistMbid) === artistMbid);
    const known = new Map(this.db.select().from(musicAlbums).where(eq(musicAlbums.artistId, artistId)).all().map((a) => [a.mbid, a]));
    const monitored: number[] = [];
    for (const group of own) {
      const values = describedAlbum(group);
      const row = known.get(group.id);
      if (!row) {
        const monitor = monitorNew && SHOWN_TYPES.has(releaseType(group['primary-type'], group['secondary-types']));
        const added = this.db
          .insert(musicAlbums)
          .values({ artistId, mbid: group.id, ...values, monitored: monitor })
          .onConflictDoNothing()
          .returning({ id: musicAlbums.id })
          .get();
        if (added && monitor) monitored.push(added.id);
      } else if (row.title !== values.title || row.type !== values.type || row.secondaryTypes !== values.secondaryTypes || row.releaseDate !== values.releaseDate) {
        this.db.update(musicAlbums).set(values).where(eq(musicAlbums.id, row.id)).run();
      }
    }
    // Merged into another album or removed on MusicBrainz, and nothing here depends on it.
    // Recent ones are left alone: a scan may be about to give them files.
    if (own.length) {
      const listed = new Set(own.map((g) => g.id));
      const gone = [...known.values()].filter((a) => !listed.has(a.mbid) && !a.monitored && Date.now() - a.addedAt.getTime() > DAY).map((a) => a.id);
      for (const ids of chunks(gone)) {
        this.db
          .delete(musicAlbums)
          .where(and(inArray(musicAlbums.id, ids), sql`NOT EXISTS (SELECT 1 FROM music_files f WHERE f.album_id = "music_albums"."id")`))
          .run();
      }
    }
    return monitored;
  }

  /** The photo and biography, saved when found. Never fails. */
  private async addExtras(artistId: number, details: MbArtist): Promise<void> {
    try {
      const titles = this.db.select({ title: musicAlbums.title }).from(musicAlbums).where(eq(musicAlbums.artistId, artistId)).limit(200).all();
      const [photo, biography] = await Promise.all([
        this.info.photo(details.mbid, details.name, titles.map((t) => t.title)),
        this.info.biography(details.mbid, details.links),
      ]);
      const found = { ...(photo ?? {}), ...(biography ? { overview: biography.text } : {}) };
      if (Object.keys(found).length) this.db.update(musicArtists).set(found).where(eq(musicArtists.id, artistId)).run();
    } catch (error) {
      this.log.debug({ err: error, artistId }, 'Could not save an artist photo or biography');
    }
  }

  // Internals ----------------------------------------------------------------

  private share<T>(key: string, run: () => Promise<T>): Promise<T> {
    const pending = this.running.get(key);
    if (pending) return pending as Promise<T>;
    const promise = run().finally(() => this.running.delete(key));
    this.running.set(key, promise);
    return promise;
  }

  private artistRow(mbid: string): MusicArtist | undefined {
    return this.db.select().from(musicArtists).where(eq(musicArtists.mbid, mbid)).get();
  }

  private albumRow(mbid: string): MusicAlbum | undefined {
    return this.db.select().from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get();
  }

  private tracksOf(albumId: number): MusicTrack[] {
    return this.db.select().from(musicTracks).where(eq(musicTracks.albumId, albumId)).orderBy(asc(musicTracks.medium), asc(musicTracks.position)).all();
  }
}

const described = (artist: MbArtist) => ({
  name: artist.name,
  sortName: artist.sortName,
  disambiguation: artist.disambiguation,
  genres: JSON.stringify(pickGenres(artist.genres, { artistName: artist.name, source: 'musicbrainz', limit: 5 })),
});

const describedAlbum = (group: MbReleaseGroup) => ({
  title: group.title,
  type: group['primary-type'] ?? null,
  secondaryTypes: JSON.stringify(group['secondary-types'] ?? []),
  releaseDate: group['first-release-date'] || null,
});

/** Few enough at a time for SQLite's limit on bound values. */
function chunks<T>(items: T[], size = 200): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}
