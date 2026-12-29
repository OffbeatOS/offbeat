import type { ActivityHistory, ActivityItem, ActivitySnapshot, AddResult, HistoryItem } from '@offbeat/shared';
import { and, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { HttpError } from '../api/errors.js';
import type { Catalog } from '../catalog/catalog.js';
import type { Db } from '../db/index.js';
import { downloads as downloadRows, musicAlbums, musicArtists, musicHistory, users } from '../db/schema.js';
import type { Downloads } from '../downloads/downloads.js';
import type { Importer } from '../downloads/importer.js';
import type { MusicBrainzClient } from '../integrations/musicbrainz/client.js';
import type { ImageUrls } from '../library/image-urls.js';
import type { AlbumSearches } from '../music/acquisition.js';
import type { Metadata } from '../music/contracts.js';
import { ACTIVE_STATES } from './mapping.js';

export type ActivityEvent = { type: 'activity'; data: ActivitySnapshot } | { type: 'add-result'; data: AddResult };
type Listener = (event: ActivityEvent) => void;

interface PendingAdd {
  albumMbid: string;
  artistMbid: string;
  albumTitle: string;
  artistName: string;
  userId: number | null;
}

interface FailedAdd extends PendingAdd {
  error: string;
  at: number;
}

export interface ActivityOptions {
  /** Start polling when the app is ready. Default true; tests that drive polling by hand turn it off. */
  autoStart?: boolean;
  /** Poll interval while something is moving and a browser is watching. */
  activeMs?: number;
  /** Poll interval when nothing is moving but a browser is watching. */
  watchedIdleMs?: number;
  /** Poll interval with no browsers connected. */
  unwatchedMs?: number;
  /** How long to keep the active interval after something that may lead to a download. */
  burstMs?: number;
  /** A poll taking longer than this is abandoned, so one stuck request cannot stop Activity. */
  pollTimeoutMs?: number;
}

const FAILED_ADD_TTL_MS = 24 * 60 * 60 * 1000;
/** How much of the history every change carries. */
const LATEST_HISTORY = 30;

/**
 * What the library is busy with: adds, searches, downloads, and imports. The single poller for
 * the download clients. Browsers subscribe (over SSE) instead of polling; the poll rate follows
 * how busy things are and whether anyone is watching. Also runs background album adds, so a
 * slow add never blocks a request.
 */
export class Activity {
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Map<string, PendingAdd>();
  private readonly failedAdds = new Map<string, FailedAdd>();
  private snapshot: ActivitySnapshot = { attention: [], inProgress: [], history: [], updatedAt: null, error: null };
  private lastKey = '';
  /** Poll at the active interval until then, even while nothing seems to move. */
  private burstUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = 0;
  private running: Promise<void> | null = null;
  private publishing = false;
  private stopped = true;

  constructor(
    private readonly db: Db,
    private readonly catalog: Pick<Catalog, 'addAlbum' | 'isAdding'>,
    private readonly downloads: Downloads,
    private readonly importer: Importer,
    private readonly searches: AlbumSearches,
    private readonly metadata: Pick<Metadata, 'ensureAlbum'>,
    private readonly musicbrainz: Pick<MusicBrainzClient, 'releaseGroup'>,
    private readonly images: ImageUrls,
    private readonly log: FastifyBaseLogger,
    private readonly options: ActivityOptions = {},
  ) {
    catalog.isAdding = (mbid) => this.pending.has(mbid);
    searches.onChange = () => this.changed();
    downloads.subscribe((event) => {
      if (event.type === 'changed') this.changed();
    });
  }

  start() {
    this.stopped = false;
    this.schedule(0);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  current(): ActivitySnapshot {
    return this.snapshot;
  }

  /** Receive every change. The current snapshot is sent right away. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener({ type: 'activity', data: this.snapshot });
    if (this.listeners.size === 1) this.wake(); // someone started watching: get fresh data now
    return () => this.listeners.delete(listener);
  }

  get subscriberCount() {
    return this.listeners.size;
  }

  /**
   * Something may soon move (a search, a retry, an add): poll now, and keep polling quickly
   * for a while. A small download can finish between two idle polls.
   */
  expectMovement(): Promise<void> {
    this.burstUntil = Date.now() + (this.options.burstMs ?? 180_000);
    return this.wake();
  }

  /** Polls now instead of waiting (after an add, a retry, or a cancel). */
  wake(): Promise<void> {
    if (this.stopped) return this.refresh();
    this.schedule(0);
    return this.running ?? Promise.resolve();
  }

  /**
   * Starts adding an album in the background. Returns at once; the result
   * arrives as an `add-result` event and in Activity.
   */
  async startAlbumAdd(albumMbid: string, artistMbid: string, userId: number | null): Promise<void> {
    if (this.pending.has(albumMbid)) return;
    const group = await this.musicbrainz.releaseGroup(albumMbid).catch(() => null);
    if (this.pending.has(albumMbid)) return;
    const add: PendingAdd = {
      albumMbid,
      artistMbid,
      albumTitle: group?.title ?? 'Album',
      artistName: group?.['artist-credit']?.[0]?.name ?? '',
      userId,
    };
    this.pending.set(albumMbid, add);
    this.failedAdds.delete(albumMbid);
    void this.expectMovement();

    void this.catalog
      .addAlbum(albumMbid, artistMbid, userId)
      .then((detail) => {
        this.emit({ type: 'add-result', data: { albumMbid, ok: true, status: detail.status, error: null } });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Could not add this album';
        this.failedAdds.set(albumMbid, { ...add, error: message, at: Date.now() });
        this.log.warn({ albumMbid, err: error }, 'Background album add failed');
        this.emit({ type: 'add-result', data: { albumMbid, ok: false, status: null, error: message } });
      })
      .finally(() => {
        this.pending.delete(albumMbid);
        void this.expectMovement();
      });
  }

  /** Retry: a failed add runs again; a failed or blocked download is given up on, and its album searched again. */
  async retry(id: string): Promise<void> {
    const [kind, key] = splitId(id);
    if (kind === 'add') {
      const failed = this.failedAdds.get(key);
      if (!failed) throw new NotFound();
      await this.startAlbumAdd(failed.albumMbid, failed.artistMbid, failed.userId);
      return;
    }
    const row = kind === 'download' ? this.downloads.get(Number(key)) : undefined;
    if (row?.status !== 'failed' && row?.status !== 'blocked') throw new NotFound();
    if (!this.searches.ready()) throw new HttpError(409, 'Connect an indexer and a download client in Settings, Integrations first');
    // One picked by hand can be for an album that is not in the library yet.
    const album =
      this.db.select({ id: musicAlbums.id }).from(musicAlbums).where(eq(musicAlbums.mbid, row.albumMbid)).get() ??
      (await this.metadata.ensureAlbum(row.albumMbid)).album;
    this.downloads.reject(row);
    this.searches.search([album.id]);
    this.log.info({ downloadId: row.id, albumMbid: row.albumMbid }, 'Retrying: searching for another release');
    await this.expectMovement();
  }

  /** Cancel: stops a download, or clears a failed or blocked one. */
  async cancel(id: string, options: { deleteFiles?: boolean } = {}): Promise<void> {
    const [kind, key] = splitId(id);
    if (kind !== 'download' || !(await this.downloads.remove(Number(key), options))) throw new NotFound();
    await this.wake();
  }

  /** Imports a blocked download although it does not match well. */
  async import(id: string): Promise<void> {
    const [kind, key] = splitId(id);
    if (kind !== 'download' || !this.importer.force(Number(key))) throw new NotFound();
    await this.expectMovement();
  }

  // Polling --------------------------------------------------------------------

  private schedule(delayMs: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      // A poll never takes the loop down with it.
      void this.refresh()
        .catch((error: unknown) => this.log.warn({ err: error }, 'Activity poll failed'))
        .finally(() => {
          // Unless something asked for an earlier one meanwhile.
          if (!this.timer) this.schedule(this.nextDelay());
        });
    }, delayMs);
  }

  private nextDelay(): number {
    const moving =
      Date.now() < this.burstUntil || this.snapshot.inProgress.some((item) => ACTIVE_STATES.has(item.state));
    if (this.listeners.size === 0) return moving ? 15_000 : (this.options.unwatchedMs ?? 120_000);
    return moving ? (this.options.activeMs ?? 3000) : (this.options.watchedIdleMs ?? 30_000);
  }

  /** One poll. Concurrent callers share the same run. */
  refresh(): Promise<void> {
    this.running ??= this.pollWithTimeout().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** One poll, abandoned (and reported) if it outlives `pollTimeoutMs`. */
  private async pollWithTimeout() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = this.options.pollTimeoutMs ?? 45_000;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), limit);
    });
    try {
      // Its trouble ends up in `downloads.error`, and never hides the rest.
      const outcome = await Promise.race([this.downloads.refresh().then(() => 'done' as const), timedOut]);
      if (outcome === 'timeout') {
        this.log.warn({ ms: limit }, 'Asking the download clients got stuck; abandoned it');
        this.publish('A download client is taking too long to answer. Showing the last known activity.');
        return;
      }
      // Imports take as long as they take; changes are published as they happen.
      void this.importer.run();
      this.publish();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Something moved outside a poll. Changes in one go are sent as one. */
  private changed() {
    if (this.publishing) return;
    this.publishing = true;
    setImmediate(() => {
      this.publishing = false;
      this.publish();
      // The next poll may have been planned for when nothing was going on.
      const delay = this.nextDelay();
      if (this.timer && Date.now() + delay < this.timerAt) this.schedule(delay);
    });
  }

  /** Sends out what is going on now, if that changed. */
  private publish(error: string | null = this.downloads.error ?? this.searches.error) {
    let next: ActivitySnapshot;
    try {
      next = this.build(error);
    } catch (e) {
      // During shutdown the database can close under a running poll.
      this.log.debug({ err: e }, 'Activity not published');
      return;
    }
    this.snapshot = next;
    const key = JSON.stringify({ ...next, updatedAt: null });
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.emit({ type: 'activity', data: next });
  }

  private build(error: string | null): ActivitySnapshot {
    const adds = this.adds();
    const searching = this.searchItems();
    const own = this.downloads.activity(new Set(searching.map((item) => item.albumMbid!)));
    return {
      attention: [...own.attention, ...adds.filter((i) => i.state === 'failed')],
      inProgress: [...own.inProgress, ...adds.filter((i) => i.state !== 'failed'), ...searching],
      history: this.history(LATEST_HISTORY).items,
      updatedAt: new Date().toISOString(),
      error,
    };
  }

  private adds(): ActivityItem[] {
    const cutoff = Date.now() - FAILED_ADD_TTL_MS;
    for (const [key, failed] of this.failedAdds) if (failed.at < cutoff) this.failedAdds.delete(key);
    if (!this.pending.size && !this.failedAdds.size) return [];
    const names = new Map(this.db.select({ id: users.id, username: users.username }).from(users).all().map((u) => [u.id, u.username]));
    const base = (add: PendingAdd) => {
      const name = add.userId === null ? undefined : names.get(add.userId);
      return this.item(`add:${add.albumMbid}`, add, name ? `requested by ${name}` : 'Requested in Offbeat');
    };
    return [
      ...[...this.pending.values()].map((add): ActivityItem => ({ ...base(add), state: 'adding', detail: 'Adding to your library' })),
      ...[...this.failedAdds.values()].map(
        (add): ActivityItem => ({ ...base(add), state: 'failed', detail: 'Could not add', reason: add.error, canRetry: true }),
      ),
    ];
  }

  private searchItems(): ActivityItem[] {
    const ids = this.searches.searching();
    if (!ids.length) return [];
    const rows = new Map(
      this.db
        .select({
          id: musicAlbums.id,
          albumMbid: musicAlbums.mbid,
          albumTitle: musicAlbums.title,
          artistMbid: musicArtists.mbid,
          artistName: musicArtists.name,
        })
        .from(musicAlbums)
        .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
        .where(inArray(musicAlbums.id, ids))
        .all()
        .map((row) => [row.id, row]),
    );
    const requested = this.downloads.requested([...rows.values()].map((row) => row.albumMbid));
    return ids.flatMap((id): ActivityItem[] => {
      const row = rows.get(id);
      if (!row) return [];
      return [
        {
          ...this.item(`search:${id}`, row, requested.get(row.albumMbid) ?? 'Found by Offbeat'),
          state: 'searching',
          detail: this.searches.searchingNow === id ? 'Checking indexers' : 'Waiting to be searched',
        },
      ];
    });
  }

  /** What happened, newest first. A failure that still needs attention is listed there, not here. */
  history(limit: number): ActivityHistory {
    const rows = this.db
      .select({ history: musicHistory, download: downloadRows })
      .from(musicHistory)
      .leftJoin(downloadRows, eq(musicHistory.downloadId, downloadRows.id))
      .where(
        and(
          ne(musicHistory.event, 'grabbed'),
          or(ne(musicHistory.event, 'failed'), isNull(downloadRows.status), ne(downloadRows.status, 'failed')),
        ),
      )
      .orderBy(desc(musicHistory.at), desc(musicHistory.id))
      .limit(limit + 1)
      .all();
    const shown = rows.slice(0, limit);
    const sources = this.downloads.sources(shown.flatMap((r) => (r.download ? [r.download] : [])));
    const requested = this.downloads.requested(shown.filter((r) => !r.download).map((r) => r.history.albumMbid));
    const items = shown.map(({ history: h, download }): HistoryItem => {
      const event = h.event as HistoryItem['event'];
      return {
        id: `history:${h.id}`,
        event,
        // Of an import, that is only the name of the release.
        detail: event === 'imported' || event === 'upgraded' ? null : h.detail,
        albumMbid: h.albumMbid,
        albumTitle: h.albumTitle,
        artistMbid: h.artistMbid,
        artistName: h.artistName,
        coverUrl: this.images.releaseGroupCover(h.albumMbid),
        date: h.at.toISOString(),
        source: (download && sources.get(download.id)) ?? requested.get(h.albumMbid) ?? (event === 'not-found' ? 'Wanted' : 'Found by Offbeat'),
      };
    });
    return { items, more: rows.length > limit };
  }

  private item(id: string, album: Omit<PendingAdd, 'userId'>, source: string): ActivityItem {
    return {
      id,
      state: 'queued',
      albumMbid: album.albumMbid,
      albumTitle: album.albumTitle,
      artistMbid: album.artistMbid,
      artistName: album.artistName,
      coverUrl: this.images.releaseGroupCover(album.albumMbid),
      progress: null,
      detail: '',
      reason: null,
      messages: [],
      source,
      canRetry: false,
      canCancel: false,
      canImport: false,
    };
  }

  private emit(event: ActivityEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.warn({ err: error }, 'Activity listener failed');
      }
    }
  }
}

export class NotFound extends Error {}

function splitId(id: string): [string, string] {
  const index = id.indexOf(':');
  return index < 0 ? ['', ''] : [id.slice(0, index), id.slice(index + 1)];
}
