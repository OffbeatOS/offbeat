import type { FoundRelease, ReleaseQuality } from '@offbeat/shared';
import { and, count, eq, gt, inArray, max } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { downloads as downloadRows, musicAlbums, musicArtists, musicFiles, musicTracks, releaseBlocklist } from '../db/schema.js';
import type { Download, Downloads } from '../downloads/downloads.js';
import type { Finder } from '../finder/finder.js';
import { IndexerError } from '../indexers/source.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { DownloadClientError, DownloadRefused } from '../downloads/client.js';
import type { SettingsStore } from '../settings/store.js';
import type { Acquisition, MusicAlbum } from './contracts.js';
import { loadLibraryOptions } from './options.js';
import { type AlbumFiles, nextSearchAt, picker, releaseTime, wanted, worstQuality } from './pick.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface AcquisitionOptions {
  /** How often to see whether a scheduled search is due; null turns the schedule off (tests). */
  tickMs?: number | null;
  /** Time between scheduled searches, however many albums are waiting. */
  spacingMs?: number;
  /** Albums searched in a day before the schedule holds off. Albums that just came out are exempt. */
  dailyLimit?: number;
  /** Pause between the searches someone asked for. */
  gapMs?: number;
}

/** An album stays "just out" this long, and goes before everything else. */
const NEW_RELEASE_MS = 14 * DAY_MS;
/** After this many failed downloads of one album in a day, only a person or the schedule tries again. */
const MAX_FAILURES_A_DAY = 4;
/** Releases tried in one search, when an indexer or a download client refuses the best one. */
const MAX_TRIES = 3;
/** The schedule waits this long after the indexers, the download clients, or MusicBrainz could not be reached. */
const PAUSE_MS = 30 * MINUTE_MS;
/** An album whose search went wrong for another reason is left alone this long. */
const SKIP_MS = 6 * 60 * MINUTE_MS;

/** Asked for by a person, due on the schedule, or following a failed download. */
type Reason = 'asked' | 'scheduled' | 'failure';

interface Wanted {
  id: number;
  since: number;
  kind: 'missing' | 'upgrade';
  isNew: boolean;
  due: number;
}

/**
 * Finds and fetches what is wanted: albums someone added, and, on a schedule, monitored albums
 * that are missing or could be better. Searches run one at a time. When each album was last
 * searched is in the database, and the pace of the schedule follows from that, so a restart
 * never sets off a burst.
 */
export class AlbumSearches implements Acquisition {
  private readonly queue = new Map<number, Reason>();
  private current: number | null = null;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private pausedUntil = 0;
  private readonly skipUntil = new Map<number, number>();
  private wakeUp: (() => void) | null = null;
  private failure: { message: string; at: number } | null = null;
  /** Told whenever `searching()` changes. */
  onChange: () => void = () => undefined;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly finder: Pick<Finder, 'releases'>,
    private readonly downloads: Downloads,
    /** Whether there is an indexer to search and a client to download with. */
    private readonly connected: () => boolean,
    private readonly log: FastifyBaseLogger,
    private readonly options: AcquisitionOptions = {},
  ) {
    downloads.subscribe((event) => {
      if (event.type === 'failed') this.searchAfterFailure(event.download);
    });
  }

  start() {
    const every = this.options.tickMs === undefined ? MINUTE_MS : this.options.tickMs;
    if (every === null) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.log.warn({ err: error }, 'Could not look for albums to search');
      }
    }, every);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.queue.clear();
    this.wakeUp?.();
  }

  /** Why the last search could not reach the indexers or the download clients, until the schedule may try again. */
  get error(): string | null {
    return this.failure && Date.now() - this.failure.at < PAUSE_MS ? this.failure.message : null;
  }

  ready(): boolean {
    return this.connected();
  }

  search(albumIds: number[]) {
    this.enqueue(albumIds, 'asked');
  }

  /** Albums that turned up in a metadata refresh (`Metadata.onNewAlbums`). */
  newAlbums(albumIds: number[]) {
    if (loadLibraryOptions(this.settings).searchAutomatically) this.enqueue(albumIds, 'scheduled');
  }

  searching(): number[] {
    return [...(this.current === null ? [] : [this.current]), ...this.queue.keys()];
  }

  /** The album whose indexers are being asked right now; the others in `searching()` wait. */
  get searchingNow(): number | null {
    return this.current;
  }

  /** Resolves once nothing is being searched (tests). */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  // The schedule -----------------------------------------------------------------

  /** Starts at most one scheduled search, if it is time for one. */
  tick(now = Date.now()) {
    if (this.stopped || this.current !== null || this.queue.size || now < this.pausedUntil) return;
    if (!loadLibraryOptions(this.settings).searchAutomatically || !this.connected()) return;
    // Searches people asked for count too: they spend the same indexer quota.
    const last = this.db.select({ at: max(musicAlbums.searchedAt) }).from(musicAlbums).get()?.at;
    if (last && now - last.getTime() < (this.options.spacingMs ?? 15 * MINUTE_MS)) return;
    const today = this.db.select({ n: count() }).from(musicAlbums).where(gt(musicAlbums.searchedAt, new Date(now - DAY_MS))).get()!.n;
    const spent = today >= (this.options.dailyLimit ?? 60);
    const next = this.due(now).find((album) => album.isNew || !spent);
    if (next) this.enqueue([next.id], 'scheduled');
  }

  /** Monitored, released albums whose next search is due, or all that are wanted, most pressing first. */
  due(now = Date.now(), all = false): Wanted[] {
    const options = loadLibraryOptions(this.settings);
    const albums = this.db
      .select({ album: musicAlbums })
      .from(musicAlbums)
      // An artist that is not monitored pauses all of its albums.
      .innerJoin(musicArtists, and(eq(musicAlbums.artistId, musicArtists.id), eq(musicArtists.monitored, true)))
      .where(eq(musicAlbums.monitored, true))
      .all()
      .map((r) => r.album);
    const files = this.files(null, options.qualities);
    const busy = new Set(
      this.db
        .select({ mbid: downloadRows.albumMbid })
        .from(downloadRows)
        // A blocked one waits for a person to choose.
        .where(inArray(downloadRows.status, ['active', 'completed', 'blocked']))
        .all()
        .map((r) => r.mbid),
    );
    const found: Wanted[] = [];
    for (const album of albums) {
      const released = releaseTime(album.releaseDate);
      if ((released ?? 0) > now || busy.has(album.mbid) || (this.skipUntil.get(album.id) ?? 0) > now) continue;
      const have = files.get(album.id) ?? NO_FILES;
      const kind = wanted(have, options);
      if (!kind) continue;
      const since = kind === 'upgrade' ? have.newest : Math.max(album.addedAt.getTime(), released ?? 0);
      const due = nextSearchAt(kind, since, album.searchedAt?.getTime() ?? null);
      if (due > now && !all) continue;
      found.push({ id: album.id, since, kind, due, isNew: kind === 'missing' && released !== null && now - released < NEW_RELEASE_MS });
    }
    return found.sort(
      (a, b) => Number(b.isNew) - Number(a.isNew) || Number(a.kind === 'upgrade') - Number(b.kind === 'upgrade') || a.due - b.due,
    );
  }

  /** What there is of one album, or of all. */
  private files(albumId: number | null, qualities: ReleaseQuality[]): Map<number, AlbumFiles & { newest: number }> {
    const tracks = this.db
      .select({ albumId: musicTracks.albumId, total: count(), there: count(musicTracks.fileId) })
      .from(musicTracks)
      .where(albumId === null ? undefined : eq(musicTracks.albumId, albumId))
      .groupBy(musicTracks.albumId)
      .all();
    const incomplete = new Set(tracks.filter((t) => t.there < t.total).map((t) => t.albumId));
    const byAlbum = new Map<number, { qualities: ReleaseQuality[]; newest: number }>();
    for (const row of this.db
      .select({ albumId: musicFiles.albumId, quality: musicFiles.quality, newest: max(musicFiles.addedAt) })
      .from(musicFiles)
      .where(albumId === null ? undefined : eq(musicFiles.albumId, albumId))
      .groupBy(musicFiles.albumId, musicFiles.quality)
      .all()) {
      if (row.albumId === null) continue;
      const entry = byAlbum.get(row.albumId) ?? { qualities: [], newest: 0 };
      entry.qualities.push(row.quality as ReleaseQuality);
      entry.newest = Math.max(entry.newest, row.newest?.getTime() ?? 0);
      byAlbum.set(row.albumId, entry);
    }
    return new Map(
      [...byAlbum].map(([id, entry]) => [id, { missing: incomplete.has(id), quality: worstQuality(entry.qualities, qualities), newest: entry.newest }]),
    );
  }

  // Searching ---------------------------------------------------------------------

  /** Looks for another release after a failure, a few times a day at most. */
  private searchAfterFailure(download: Download) {
    const row = this.db
      .select({ id: musicAlbums.id, monitored: musicAlbums.monitored, artistMonitored: musicArtists.monitored })
      .from(musicAlbums)
      .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
      .where(eq(musicAlbums.mbid, download.albumMbid))
      .get();
    if (!row) return;
    const watched = row.monitored && row.artistMonitored && loadLibraryOptions(this.settings).searchAutomatically;
    if (!download.automatic && !watched) return;
    if (this.downloads.failuresSince(download.albumMbid, new Date(Date.now() - DAY_MS)) >= MAX_FAILURES_A_DAY) {
      this.log.info({ albumMbid: download.albumMbid }, 'Too many failed downloads of this album today; not searching again yet');
      return;
    }
    this.enqueue([row.id], 'failure');
  }

  private enqueue(albumIds: number[], reason: Reason) {
    if (this.stopped || !this.connected()) return;
    for (const id of albumIds) if (this.current !== id && !this.queue.has(id)) this.queue.set(id, reason);
    if (!this.queue.size) return;
    this.onChange();
    this.running ??= this.run()
      .catch((error: unknown) => this.log.warn({ err: error }, 'Album searches stopped'))
      .finally(() => {
        this.running = null;
        this.current = null;
        this.onChange();
      });
  }

  private async run() {
    // Lets a caller finish what it is doing first (an add, in a transaction).
    await Promise.resolve();
    while (!this.stopped) {
      const next = this.queue.entries().next().value;
      if (!next) return;
      const [id, reason] = next;
      this.queue.delete(id);
      this.current = id;
      this.onChange();
      let asked = false;
      try {
        asked = await this.searchOne(id, reason);
      } catch (error) {
        this.trouble(id, error);
      }
      this.current = null;
      if (this.queue.size && asked) await this.pause(this.options.gapMs ?? 2000);
    }
  }

  /** False when the indexers did not have to be asked. */
  private async searchOne(id: number, reason: Reason): Promise<boolean> {
    const album = this.album(id);
    if (!album || !this.connected()) return false;
    if ((releaseTime(album.releaseDate) ?? 0) > Date.now()) return false; // the schedule gets it once it is out
    if (this.downloads.has(album.mbid, ['active', 'completed'])) return false;
    const options = loadLibraryOptions(this.settings);
    if (!wanted(this.files(id, options.qualities).get(id) ?? NO_FILES, options)) return false;

    const { releases } = await this.finder.releases(album.mbid);
    this.failure = null;
    this.pausedUntil = 0;
    const now = this.album(id);
    // It can have been removed, or no longer wanted, in the time that took.
    if (this.stopped || !now || (reason === 'scheduled' && !now.monitored)) return true;
    this.searched(id, new Date());
    try {
      await this.download(now, releases, reason);
    } catch (error) {
      // Not the album's fault, so this search should not lengthen its wait.
      if (error instanceof DownloadClientError) this.searched(id, album.searchedAt);
      throw error;
    }
    return true;
  }

  /** Downloads one of these releases if the album still wants it: new posts, found without a search. True when it did. */
  async consider(id: number, releases: FoundRelease[]): Promise<boolean> {
    const album = this.album(id);
    if (this.stopped || this.current === id || !album?.monitored || !this.connected()) return false;
    if (this.downloads.has(album.mbid, ['active', 'completed', 'blocked'])) return false;
    const options = loadLibraryOptions(this.settings);
    if (!wanted(this.files(id, options.qualities).get(id) ?? NO_FILES, options)) return false;
    await this.download(album, releases, 'scheduled');
    return this.downloads.has(album.mbid, ['active']);
  }

  /** Sends the best release that is accepted, moving on when one is refused. */
  private async download(album: MusicAlbum, releases: FoundRelease[], reason: Reason) {
    const options = loadLibraryOptions(this.settings);
    const have = this.files(album.id, options.qualities).get(album.id) ?? NO_FILES;
    const { ids, titles } = this.notAgain(album.mbid, have, reason);
    const pick = picker({
      qualities: options.qualities,
      upgradeUntil: options.upgradeUntil,
      missing: have.missing || have.quality === null,
      blocked: ids,
      failedTitles: titles,
    });
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      const release = pick(releases, have.quality);
      if (!release) break;
      ids.add(release.id);
      try {
        await this.downloads.start(album.mbid, release.id, null, { automatic: true });
        return;
      } catch (error) {
        if (error instanceof DownloadRefused) {
          this.downloads.blocklist({ albumMbid: album.mbid, releaseId: release.id, releaseTitle: release.title }, 'The download client would not take it');
        } else if (!(error instanceof IndexerError)) throw error;
        // An indexer's refusal is often a daily limit, so that release may be fine another day.
        this.log.info({ albumMbid: album.mbid, reason: (error as Error).message }, 'A release was refused; trying the next');
      }
    }
    this.log.info({ albumMbid: album.mbid, found: releases.length }, 'No release to download for this album');
  }

  /** Releases this album already had its chance with. */
  private notAgain(albumMbid: string, have: AlbumFiles, reason: Reason) {
    const failed = this.db.select().from(releaseBlocklist).where(eq(releaseBlocklist.albumMbid, albumMbid)).all();
    const ids = new Set(failed.map((r) => r.releaseId));
    // One that was imported and left tracks missing would do so again.
    if (have.quality !== null) for (const d of this.downloads.ofAlbum(albumMbid, ['imported'])) ids.add(d.releaseId);
    // One that somebody cancelled only comes back when somebody asks.
    if (reason !== 'asked') for (const d of this.downloads.ofAlbum(albumMbid, ['removed'])) ids.add(d.releaseId);
    return { ids, titles: new Set(failed.map((r) => r.releaseTitle)) };
  }

  private trouble(id: number, error: unknown) {
    if (error instanceof IndexerError || error instanceof DownloadClientError) {
      // The rest would run into the same, slowly. The schedule finds them again later.
      this.failure = { message: error.message, at: Date.now() };
      this.pausedUntil = Date.now() + PAUSE_MS;
      this.log.warn({ reason: error.message, dropped: this.queue.size }, 'Album searches paused');
      this.queue.clear();
      return;
    }
    // MusicBrainz being down would fail every album the same way.
    if (error instanceof MusicBrainzError && !(error instanceof MusicBrainzNotFound)) this.pausedUntil = Date.now() + PAUSE_MS;
    else this.skipUntil.set(id, Date.now() + SKIP_MS);
    this.log.warn({ err: error, albumId: id }, 'An album search went wrong');
  }

  private album(id: number): MusicAlbum | undefined {
    return this.db.select().from(musicAlbums).where(eq(musicAlbums.id, id)).get();
  }

  private searched(id: number, at: Date | null) {
    this.db.update(musicAlbums).set({ searchedAt: at }).where(eq(musicAlbums.id, id)).run();
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

const NO_FILES = { missing: true, quality: null, newest: 0 };
