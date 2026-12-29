import type { FoundRelease, SearchBacklog } from '@offbeat/shared';
import { and, count, desc, eq, gt, inArray, max } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { downloads as downloadRows, musicAlbums, musicArtists, musicHistory, releaseBlocklist } from '../db/schema.js';
import type { Download, Downloads } from '../downloads/downloads.js';
import type { Finder } from '../finder/finder.js';
import { loadReleaseOptions } from '../finder/options.js';
import { IndexerError } from '../indexers/source.js';
import { recordJob } from '../library/jobs.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { DownloadClientError, DownloadRefused } from '../downloads/client.js';
import type { SettingsStore } from '../settings/store.js';
import { judgedBy, onDisk } from './album-files.js';
import type { Acquisition, MusicAlbum } from './contracts.js';
import { loadLibraryOptions } from './options.js';
import { type AlbumFiles, type PickRules, nextSearchAt, picker, releaseTime, shortfall, waitsUntil, wanted } from './pick.js';
import { optionsByProfile, optionsForArtist } from './profiles.js';
import { searchNote } from './search-note.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Searches in a day. One can take several requests to every indexer, and many allow only a hundred or so. */
const DAILY_LIMIT = 60;
const TURN_MS = 2 * MINUTE_MS;

export interface AcquisitionOptions {
  /** How often to see whether a scheduled search is due; null turns the schedule off (tests). */
  tickMs?: number | null;
  /** Time between scheduled searches, however many albums are waiting. */
  spacingMs?: number;
  /** Albums searched in a day before the schedule holds off. Albums that just came out are exempt. */
  dailyLimit?: number;
  /** Time between searches of albums somebody asked for in bulk (`searchInTurn`). The daily limit holds for them too. */
  turnMs?: number;
  /** Pause between the searches someone asked for one by one. */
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
export const NOT_CONNECTED = 'Connect an indexer and a download client in Settings, Integrations first.';

/** Albums waiting for their turn, by id, in order. In the settings, so a restart does not forget them. */
const WAITING = 'search-waiting';
const waitingSchema = z.array(z.number());

/** When to look again for an album whose release is waiting for one of the preferred kind, by album id. */
const LOOK_AGAIN = 'search-again';
const againSchema = z.record(z.string(), z.number());

/** What became of the releases an album was offered: `later` means one of them may still be taken. */
export type Considered = 'sent' | 'later' | 'no';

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
    private readonly finder: Pick<Finder, 'releases' | 'downloadable'>,
    private readonly downloads: Downloads,
    /** Whether there is an indexer to search and a client to download with. */
    private readonly connected: () => boolean,
    private readonly log: FastifyBaseLogger,
    private readonly options: AcquisitionOptions = {},
  ) {
    downloads.subscribe((event) => {
      if (event.type === 'failed') this.searchAfterFailure(event.download);
      // What an earlier search came to no longer says anything about this album.
      if (event.type === 'imported') this.db.update(musicAlbums).set({ searchNote: null }).where(eq(musicAlbums.mbid, event.download.albumMbid)).run();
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
    if (!this.connected()) for (const id of albumIds) this.note(id, `Not searched. ${NOT_CONNECTED}`);
    this.enqueue(albumIds, 'asked');
  }

  /**
   * Searches many albums because somebody asked: one at a time, spaced out, and within the
   * daily limit, since every search spends the indexers' quota. The schedule starts them.
   */
  searchInTurn(albumIds: number[]): SearchBacklog {
    this.saveWaiting([...new Set([...this.waiting(), ...albumIds])]);
    this.tick();
    return this.backlog();
  }

  /** Albums somebody asked for that wait for their turn. */
  waiting(): number[] {
    return this.settings.get(WAITING, waitingSchema) ?? [];
  }

  forgetWaiting() {
    this.saveWaiting([]);
  }

  /** Albums that were removed from the library do not get their turn any more. */
  drop(albumIds: number[]) {
    const gone = new Set(albumIds);
    for (const id of gone) this.queue.delete(id);
    const waiting = this.waiting();
    const left = waiting.filter((id) => !gone.has(id));
    if (left.length < waiting.length) this.saveWaiting(left);
    for (const id of gone) this.lookAgain(id, null);
  }

  private again(): Record<string, number> {
    return this.settings.get(LOOK_AGAIN, againSchema) ?? {};
  }

  /** Has the schedule search for an album at a time, sooner than it would. Null forgets that. */
  private lookAgain(albumId: number, at: number | null) {
    const { [albumId]: before, ...others } = this.again();
    if (at === null && before === undefined) return;
    const next = at === null ? others : { ...others, [albumId]: Math.min(at, before ?? Infinity) };
    if (Object.keys(next).length) this.settings.set(LOOK_AGAIN, next, { encrypted: false });
    else this.settings.delete(LOOK_AGAIN);
  }

  backlog(): SearchBacklog {
    return { waiting: this.waiting().length, finishesAt: this.finishTime([]) };
  }

  /** About when the albums waiting, and these after them, have all been searched. Null when there are none. */
  finishTime(more: number[], now = Date.now()): string | null {
    const waiting = new Set([...this.waiting(), ...more]).size;
    if (!waiting) return null;
    const limit = this.options.dailyLimit ?? DAILY_LIMIT;
    const spacing = this.options.turnMs ?? TURN_MS;
    // When each search of the last day was, and then of each to come: the limit holds for any 24 hours.
    const times = this.db
      .select({ at: musicAlbums.searchedAt })
      .from(musicAlbums)
      .where(gt(musicAlbums.searchedAt, new Date(now - DAY_MS)))
      .all()
      .map((row) => row.at!.getTime())
      .sort((a, b) => a - b);
    for (let i = 0; i < waiting; i++) {
      const last = times.at(-1);
      const free = times.length >= limit ? times[times.length - limit]! + DAY_MS : 0;
      times.push(Math.max(now, this.pausedUntil, last === undefined ? 0 : last + spacing, free));
    }
    return new Date(times.at(-1)!).toISOString();
  }

  /** Why searching for this album now would do nothing, for whoever asks for it; null when it would. */
  refusal(albumId: number): string | null {
    if (!this.connected()) return NOT_CONNECTED;
    const album = this.album(albumId);
    if (!album) return 'That album is not in your library.';
    if ((releaseTime(album.releaseDate) ?? 0) > Date.now()) return `This album comes out on ${album.releaseDate}. Offbeat looks for it from then on.`;
    if (this.downloads.has(album.mbid, ['active', 'completed'])) return 'This album is already downloading.';
    if (!wanted(this.files(album), this.optionsFor(album))) return 'You already have this album in the quality you want.';
    return null;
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

  /** Starts at most one search, if it is time for one: what just came out, then what somebody asked for, then what is due. */
  tick(now = Date.now()) {
    if (this.stopped || this.current !== null || this.queue.size || now < this.pausedUntil) return;
    if (!this.connected()) return;
    const automatic = loadLibraryOptions(this.settings).searchAutomatically;
    // Searches people asked for count too: they spend the same indexer quota.
    const last = this.db.select({ at: max(musicAlbums.searchedAt) }).from(musicAlbums).get()?.at;
    const passed = last ? now - last.getTime() : Infinity;
    const scheduled = automatic && passed >= (this.options.spacingMs ?? 15 * MINUTE_MS);
    const asked = passed >= (this.options.turnMs ?? TURN_MS) ? this.nextWaiting() : null;
    if (!scheduled && asked === null) return;
    const today = this.db.select({ n: count() }).from(musicAlbums).where(gt(musicAlbums.searchedAt, new Date(now - DAY_MS))).get()!.n;
    const spent = today >= (this.options.dailyLimit ?? DAILY_LIMIT);
    const due = automatic ? this.due(now) : [];
    const fresh = due.find((album) => album.isNew);
    if (fresh) this.enqueue([fresh.id], 'scheduled');
    else if (spent) return;
    else if (asked !== null) this.enqueue([asked], 'asked');
    else if (due[0]) this.enqueue([due[0].id], 'scheduled');
  }

  /** The next album in turn. Ones that there is no longer a reason to search are forgotten. */
  private nextWaiting(): number | null {
    const waiting = this.waiting();
    const at = waiting.findIndex((id) => this.isMonitored(id) && this.refusal(id) === null);
    if (at !== 0 && waiting.length) this.saveWaiting(at === -1 ? [] : waiting.slice(at));
    return waiting[at] ?? null;
  }

  private isMonitored(id: number): boolean {
    const row = this.db
      .select({ album: musicAlbums.monitored, artist: musicArtists.monitored })
      .from(musicAlbums)
      .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
      .where(eq(musicAlbums.id, id))
      .get();
    return !!row && row.album && row.artist;
  }

  private saveWaiting(ids: number[]) {
    if (ids.length) this.settings.set(WAITING, ids, { encrypted: false });
    else this.settings.delete(WAITING);
  }

  /** Monitored, released albums whose next search is due, or all that are wanted, most pressing first. */
  due(now = Date.now(), all = false): Wanted[] {
    const optionsOf = optionsByProfile(this.db, this.settings);
    const albums = this.db
      .select({ album: musicAlbums, profileId: musicArtists.profileId })
      .from(musicAlbums)
      // An artist that is not monitored pauses all of its albums.
      .innerJoin(musicArtists, and(eq(musicAlbums.artistId, musicArtists.id), eq(musicArtists.monitored, true)))
      .where(eq(musicAlbums.monitored, true))
      .all();
    const files = onDisk(this.db);
    const busy = new Set(
      this.db
        .select({ mbid: downloadRows.albumMbid })
        .from(downloadRows)
        // A blocked one waits for a person to choose.
        .where(inArray(downloadRows.status, ['active', 'completed', 'blocked']))
        .all()
        .map((r) => r.mbid),
    );
    const again = this.again();
    const found: Wanted[] = [];
    for (const { album, profileId } of albums) {
      const released = releaseTime(album.releaseDate);
      if ((released ?? 0) > now || busy.has(album.mbid) || (this.skipUntil.get(album.id) ?? 0) > now) continue;
      const disk = files.get(album.id);
      const options = optionsOf(profileId);
      const kind = wanted(judgedBy(disk, options), options);
      if (!kind) continue;
      const since = kind === 'upgrade' ? disk!.newest : Math.max(album.addedAt.getTime(), released ?? 0);
      const due = Math.min(nextSearchAt(kind, since, album.searchedAt?.getTime() ?? null), again[album.id] ?? Infinity);
      if (due > now && !all) continue;
      found.push({ id: album.id, since, kind, due, isNew: kind === 'missing' && released !== null && now - released < NEW_RELEASE_MS });
    }
    return found.sort(
      (a, b) => Number(b.isNew) - Number(a.isNew) || Number(a.kind === 'upgrade') - Number(b.kind === 'upgrade') || a.due - b.due,
    );
  }

  private files(album: MusicAlbum): AlbumFiles {
    return judgedBy(onDisk(this.db, album.id).get(album.id), this.optionsFor(album));
  }

  /** The library options with the artist's quality profile. */
  private optionsFor(album: MusicAlbum) {
    return optionsForArtist(this.db, this.settings, album.artistId);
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
      this.note(row.id, `${MAX_FAILURES_A_DAY} downloads of this album failed today. Offbeat tries again another day.`);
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
        if (asked) recordJob(this.db, 'album-searches', null);
        this.hadItsTurn(id);
      } catch (error) {
        // While something is down it keeps its place; an album that fails by itself would hold up the rest.
        if (!this.trouble(id, error)) this.hadItsTurn(id);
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
    if (!wanted(this.files(album), this.optionsFor(album))) return false;

    const { releases, problems = [] } = await this.finder.releases(album.mbid);
    this.failure = null;
    this.pausedUntil = 0;
    const now = this.album(id);
    // It can have been removed, or no longer wanted, in the time that took.
    if (this.stopped || !now || (reason === 'scheduled' && !now.monitored)) return true;
    this.searched(id, new Date());
    this.lookAgain(id, null);
    try {
      const { nothing } = await this.download(now, releases, reason);
      // An indexer that did not answer may be the one that has it.
      this.note(id, nothing && [nothing, ...problems.slice(0, 2).map(withoutPlace)].join(' '));
    } catch (error) {
      // Not the album's fault, so this search should not lengthen its wait.
      if (error instanceof DownloadClientError) this.searched(id, album.searchedAt);
      throw error;
    }
    return true;
  }

  /**
   * Downloads one of these releases if the album still wants it: new posts, found without a
   * search. What a search came to stays as it is, since this was none.
   */
  async consider(id: number, releases: FoundRelease[]): Promise<Considered> {
    const album = this.album(id);
    if (this.stopped || this.current === id || !album?.monitored || !this.connected()) return 'no';
    if (this.downloads.has(album.mbid, ['active', 'completed', 'blocked'])) return 'no';
    if (!wanted(this.files(album), this.optionsFor(album))) return 'no';
    const { nothing, later } = await this.download(album, releases, 'scheduled');
    return nothing === null ? 'sent' : later ? 'later' : 'no';
  }

  /**
   * Sends the best release that is accepted, moving on when one is refused. `nothing` says why
   * none was sent, and is null when one was. `later`: one of them may be good enough before long.
   */
  private async download(album: MusicAlbum, releases: FoundRelease[], reason: Reason): Promise<{ nothing: string | null; later: boolean }> {
    const options = this.optionsFor(album);
    const have = this.files(album);
    const { ids, titles } = this.notAgain(album.mbid, have, reason);
    const chosen = loadReleaseOptions(this.settings);
    // Waiting for the preferred kind is for what Offbeat does by itself, not for somebody who asks, or after a failure.
    const takes = { ...chosen, delayHours: reason === 'scheduled' ? chosen.delayHours : 0, downloadable: this.finder.downloadable(), now: Date.now() };
    const rules: PickRules = {
      qualities: options.qualities,
      upgradeUntil: options.upgradeUntil,
      missing: have.missing || have.quality === null,
      blocked: ids,
      failedTitles: titles,
      takes,
    };
    const pick = picker(rules);
    const refusals: string[] = [];
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      const release = pick(releases, have.quality);
      if (!release) break;
      ids.add(release.id);
      try {
        await this.downloads.start(album.mbid, release.id, null, { automatic: true });
        this.lookAgain(album.id, null);
        return { nothing: null, later: false };
      } catch (error) {
        if (error instanceof DownloadRefused) {
          this.downloads.blocklist({ albumMbid: album.mbid, releaseId: release.id, releaseTitle: release.title }, 'The download client would not take it');
        } else if (!(error instanceof IndexerError)) throw error;
        refusals.push((error as Error).message);
        // An indexer's refusal is often a daily limit, so that release may be fine another day.
        this.log.info({ albumMbid: album.mbid, reason: (error as Error).message }, 'A release was refused; trying the next');
      }
    }
    this.log.info({ albumMbid: album.mbid, found: releases.length }, 'No release to download for this album');
    const short = releases.map((found) => ({ found, why: shortfall(found, rules, have.quality) }));
    const waiting = short.filter(({ why }) => why === 'waiting').map(({ found }) => waitsUntil(found, takes)!);
    if (waiting.length) this.lookAgain(album.id, Math.min(...waiting));
    return {
      nothing: searchNote({ releases, rules, current: have.quality, refusals }),
      // More people may share a new torrent soon.
      later: short.some(({ why }) => why === 'waiting' || why === 'seeders'),
    };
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

  private hadItsTurn(id: number) {
    const waiting = this.waiting();
    if (waiting.includes(id)) this.saveWaiting(waiting.filter((other) => other !== id));
  }

  /** Answers with whether something is down that every other album needs too. */
  private trouble(id: number, error: unknown): boolean {
    const note = troubleNote(error);
    recordJob(this.db, 'album-searches', note);
    this.note(id, note);
    if (error instanceof IndexerError || error instanceof DownloadClientError) {
      // Whoever asked for the others would otherwise never hear that nothing happened.
      for (const [waiting, reason] of this.queue) if (reason === 'asked') this.note(waiting, note);
      // The rest would run into the same, slowly. The schedule finds them again later.
      this.failure = { message: error.message, at: Date.now() };
      this.pausedUntil = Date.now() + PAUSE_MS;
      this.log.warn({ reason: error.message, dropped: this.queue.size }, 'Album searches paused');
      this.queue.clear();
      return true;
    }
    // MusicBrainz being down would fail every album the same way.
    const down = error instanceof MusicBrainzError && !(error instanceof MusicBrainzNotFound);
    if (down) this.pausedUntil = Date.now() + PAUSE_MS;
    else this.skipUntil.set(id, Date.now() + SKIP_MS);
    this.log.warn({ err: error, albumId: id }, 'An album search went wrong');
    return down;
  }

  private album(id: number): MusicAlbum | undefined {
    return this.db.select().from(musicAlbums).where(eq(musicAlbums.id, id)).get();
  }

  private searched(id: number, at: Date | null) {
    this.db.update(musicAlbums).set({ searchedAt: at }).where(eq(musicAlbums.id, id)).run();
  }

  /** What a search came to: on the album, and in the history when it downloaded nothing. */
  private note(id: number, searchNote: string | null) {
    this.db.update(musicAlbums).set({ searchNote }).where(eq(musicAlbums.id, id)).run();
    if (searchNote) this.remember(id, searchNote);
  }

  /**
   * The schedule can look for the same album for months, so a search that finds nothing takes
   * the place of the one before it, unless something else happened to the album in between.
   */
  private remember(id: number, detail: string) {
    const album = this.db
      .select({ albumMbid: musicAlbums.mbid, albumTitle: musicAlbums.title, artistMbid: musicArtists.mbid, artistName: musicArtists.name })
      .from(musicAlbums)
      .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
      .where(eq(musicAlbums.id, id))
      .get();
    if (!album) return;
    this.db.transaction((tx) => {
      const last = tx
        .select({ id: musicHistory.id, event: musicHistory.event })
        .from(musicHistory)
        .where(eq(musicHistory.albumMbid, album.albumMbid))
        .orderBy(desc(musicHistory.id))
        .limit(1)
        .get();
      if (last?.event === 'not-found') tx.delete(musicHistory).where(eq(musicHistory.id, last.id)).run();
      tx.insert(musicHistory).values({ ...album, event: 'not-found', detail }).run();
    });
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

/** Everybody can read these notes, and where a service runs is only for admins. */
export const withoutPlace = (sentence: string) => sentence.replace(/ at \S+\.(?=\s|$)/g, '.');

/** Without the message of an indexer or download client that cannot be reached, which can hold its address. */
function troubleNote(error: unknown): string {
  if (error instanceof IndexerError) return 'Could not search, because the indexers did not answer properly. An admin can check them in Settings, Integrations.';
  if (error instanceof DownloadClientError) return 'A release was found, but the download client did not answer. An admin can check it in Settings, Integrations.';
  if (error instanceof MusicBrainzError || error instanceof HttpError) return `Could not search. ${error.message.replace(/[.!?]?$/, '.')}`;
  return 'The search went wrong. The server logs say more.';
}
