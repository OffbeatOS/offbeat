import type { ActivityItem } from '@offbeat/shared';
import { type SQL, and, desc, eq, gt, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { formatTimeLeft } from '../activity/mapping.js';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { downloads, musicAlbums, musicHistory, releaseBlocklist, requests, users } from '../db/schema.js';
import type { Finder } from '../finder/finder.js';
import { type SabnzbdClient, SabnzbdError, type SabnzbdJob } from '../integrations/sabnzbd/client.js';
import type { ImageUrls } from '../library/image-urls.js';

export type Download = typeof downloads.$inferSelect;
type Status = Download['status'];

/** What happened to a download. Each is sent once, right after it is recorded. */
export type DownloadEvent =
  | { type: 'changed' }
  | { type: 'imported'; download: Download; upgraded: boolean }
  | { type: 'failed'; download: Download; reason: string | null }
  | { type: 'blocked'; download: Download; reasons: string[] };

/** SABnzbd can lose sight of a job for a moment as it moves to the history; only believe it after this many polls. */
const MISSES_UNTIL_GONE = 3;

/**
 * The downloads Offbeat started: sends a release to SABnzbd, follows it, and records what
 * became of it. Every step is a row, so all of it survives a restart. Files are
 * brought into the library by the Importer.
 */
export class Downloads {
  /** What SABnzbd last said about each job. */
  private readonly live = new Map<string, SabnzbdJob>();
  private readonly misses = new Map<number, number>();
  /** Albums being sent right now, so a double click cannot download twice. */
  private readonly sending = new Set<string>();
  private readonly listeners = new Set<(event: DownloadEvent) => void>();
  /** What a finished download is waiting for, when it cannot be imported yet. */
  readonly waitingFor = new Map<number, string>();
  /** Set when SABnzbd could not be asked on the last refresh. */
  error: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly sabnzbd: () => { client: SabnzbdClient; category: string } | null,
    private readonly finder: Finder,
    private readonly images: ImageUrls,
    private readonly log: FastifyBaseLogger,
  ) {}

  subscribe(listener: (event: DownloadEvent) => void) {
    this.listeners.add(listener);
  }

  /** Sends one of the releases a recent search found for this album to SABnzbd. */
  async start(
    albumMbid: string,
    releaseId: string,
    user: { id: number; username: string } | null,
    { automatic = false } = {},
  ): Promise<void> {
    const sabnzbd = this.sabnzbd();
    if (!sabnzbd) throw new HttpError(409, 'Connect SABnzbd in Settings, Integrations first');
    if (this.has(albumMbid, ['active', 'completed']) || this.sending.has(albumMbid)) {
      throw new HttpError(409, 'This album is already downloading. Cancel that in Activity first to choose another release.');
    }
    this.sending.add(albumMbid);
    try {
      const { album, release, nzb } = await this.finder.nzb(albumMbid, releaseId);
      const jobId = await sabnzbd.client.add(nzb, release.title, sabnzbd.category);
      this.db.transaction((tx) => {
        // A new try replaces the ones it answers.
        for (const old of this.ofAlbum(albumMbid, ['failed', 'blocked'])) {
          if (old.status === 'blocked') this.blocklist(old, 'It could not be imported');
          tx.update(downloads).set({ status: 'dismissed' }).where(eq(downloads.id, old.id)).run();
        }
        const { id } = tx
          .insert(downloads)
          .values({
            jobId,
            albumMbid,
            albumTitle: album.title,
            artistMbid: album.artistMbid,
            artistName: album.artistName,
            releaseTitle: release.title,
            releaseId: release.id,
            indexer: release.indexer,
            quality: release.quality,
            automatic,
            userId: user?.id ?? null,
            requestedBy: user?.username ?? null,
          })
          .returning({ id: downloads.id })
          .get();
        tx.insert(musicHistory)
          .values({ event: 'grabbed', albumMbid, albumTitle: album.title, artistMbid: album.artistMbid, artistName: album.artistName, downloadId: id, detail: release.title })
          .run();
      });
      this.log.info({ albumMbid, jobId, indexer: release.indexer, automatic }, 'Sent a release to SABnzbd');
    } finally {
      this.sending.delete(albumMbid);
    }
    this.emit({ type: 'changed' });
  }

  /** Asks SABnzbd about everything still going. Never throws: trouble ends up in `error`. */
  async refresh(): Promise<void> {
    try {
      const sabnzbd = this.sabnzbd();
      const active = this.db.select().from(downloads).where(eq(downloads.status, 'active')).all();
      if (!sabnzbd || !active.length) {
        this.error = null;
        return;
      }
      const jobs = new Map((await sabnzbd.client.jobs(active.map((d) => d.jobId))).map((job) => [job.id, job]));
      this.error = null;
      for (const row of active) {
        const job = jobs.get(row.jobId);
        if (!job) {
          const misses = (this.misses.get(row.id) ?? 0) + 1;
          this.misses.set(row.id, misses);
          if (misses >= MISSES_UNTIL_GONE) this.finish(row, { status: 'removed' });
          continue;
        }
        this.misses.delete(row.id);
        this.live.set(row.jobId, job);
        if (job.state === 'completed') this.finish(row, { status: 'completed', path: job.path });
        else if (job.state === 'failed') this.failed(row, job.error);
      }
    } catch (error) {
      this.error = error instanceof SabnzbdError ? error.message : 'Could not load downloads from SABnzbd';
      this.log.warn({ err: error }, 'Could not refresh downloads');
    }
  }

  get(id: number): Download | undefined {
    return this.db.select().from(downloads).where(eq(downloads.id, id)).get();
  }

  /** Whether this album has a download in one of these states. */
  has(albumMbid: string, statuses: Status[]): boolean {
    return this.ofAlbum(albumMbid, statuses).length > 0;
  }

  ofAlbum(albumMbid: string, statuses: Status[]): Download[] {
    return this.db
      .select()
      .from(downloads)
      .where(and(eq(downloads.albumMbid, albumMbid), inArray(downloads.status, statuses)))
      .all();
  }

  /** Finished downloads that are not in the library yet, oldest first. */
  toImport(): Download[] {
    return this.db.select().from(downloads).where(eq(downloads.status, 'completed')).orderBy(downloads.finishedAt, downloads.id).all();
  }

  /** Stops a download that is still going, or clears one that needed attention. */
  async remove(id: number): Promise<boolean> {
    const row = this.get(id);
    if (row?.status === 'failed' || row?.status === 'blocked') {
      if (row.status === 'blocked') this.blocklist(row, 'It could not be imported');
      return this.move(row, row.status, { status: 'dismissed' });
    }
    if (row?.status !== 'active') return false;
    const sabnzbd = this.sabnzbd();
    if (!sabnzbd) throw new HttpError(409, 'Connect SABnzbd in Settings, Integrations first');
    await sabnzbd.client.remove(row.jobId);
    this.finish(row, { status: 'removed' });
    return true;
  }

  /**
   * Gives up on a blocked download, so another release can be tried. It stays listed as failed
   * until one is found.
   */
  reject(row: Download) {
    if (row.status !== 'blocked') return;
    this.blocklist(row, 'It could not be imported');
    this.move(row, 'blocked', { status: 'failed', finishedAt: new Date() });
  }

  /** Puts a blocked download back in line to be imported. */
  unblock(id: number): boolean {
    const row = this.get(id);
    return row?.status === 'blocked' && this.move(row, 'blocked', { status: 'completed', error: null });
  }

  // Told by the Importer ---------------------------------------------------------

  imported(row: Download, upgraded: boolean) {
    if (!this.move(row, 'completed', { status: 'imported', error: null }, () => this.record(row, upgraded ? 'upgraded' : 'imported', row.releaseTitle))) return;
    this.waitingFor.delete(row.id);
    this.log.info({ downloadId: row.id, albumMbid: row.albumMbid, upgraded }, 'Imported a download');
    this.emit({ type: 'imported', download: row, upgraded });
    // Only tidying up: the import stands either way.
    void this.sabnzbd()
      ?.client.forget(row.jobId)
      .catch((error: unknown) => this.log.warn({ err: error }, 'Could not clear an imported download from SABnzbd'));
  }

  blocked(row: Download, reasons: string[], { quiet = false } = {}) {
    if (!this.move(row, 'completed', { status: 'blocked', error: reasons.join('\n') })) return;
    this.waitingFor.delete(row.id);
    this.log.info({ downloadId: row.id, albumMbid: row.albumMbid, reasons }, 'A download could not be imported');
    if (!quiet) this.emit({ type: 'blocked', download: row, reasons });
  }

  // Releases not to take again -----------------------------------------------------

  blocklist(row: Pick<Download, 'albumMbid' | 'releaseId' | 'releaseTitle'>, reason: string) {
    if (!row.releaseId) return;
    this.db
      .insert(releaseBlocklist)
      .values({ albumMbid: row.albumMbid, releaseId: row.releaseId, releaseTitle: row.releaseTitle, reason })
      .onConflictDoNothing()
      .run();
  }

  /** How many downloads of an album failed since then. */
  failuresSince(albumMbid: string, since: Date): number {
    return this.db
      .select({ id: musicHistory.id })
      .from(musicHistory)
      .where(and(eq(musicHistory.albumMbid, albumMbid), eq(musicHistory.event, 'failed'), gt(musicHistory.at, since)))
      .all().length;
  }

  // Activity -----------------------------------------------------------------------

  /** What Activity shows. A failure is left out while its album is being searched for again. */
  activity(searching: ReadonlySet<string>): { attention: ActivityItem[]; inProgress: ActivityItem[] } {
    const connected = !!this.sabnzbd();
    const rows = this.db
      .select()
      .from(downloads)
      .where(inArray(downloads.status, ['active', 'completed', 'blocked', 'failed']))
      .orderBy(desc(downloads.finishedAt), desc(downloads.id))
      .all();
    const sources = this.sources(rows);
    const items = (statuses: Status[]) =>
      rows
        .filter((row) => statuses.includes(row.status) && !(row.status === 'failed' && searching.has(row.albumMbid)))
        .map((row) => this.item(row, sources.get(row.id)!));
    return {
      attention: items(['blocked', 'failed']),
      // With SABnzbd disconnected there is nobody to ask, so nothing to say about active ones.
      inProgress: items(connected ? ['active', 'completed'] : ['completed']),
    };
  }

  /** Who asked for each download: whoever picked the release, or added the album. */
  sources(rows: Download[]): Map<number, string> {
    const names = new Map(this.db.select({ id: users.id, username: users.username }).from(users).all().map((u) => [u.id, u.username]));
    const added = this.requested(rows.map((r) => r.albumMbid));
    return new Map(
      rows.map((row) => {
        const name = row.userId === null ? undefined : names.get(row.userId);
        const own = name ? `requested by ${name}` : row.requestedBy ? `requested by ${row.requestedBy} (removed)` : null;
        return [row.id, own ?? added.get(row.albumMbid) ?? (row.automatic ? 'Found by Offbeat' : 'Requested in Offbeat')];
      }),
    );
  }

  /** "requested by <user>" per album somebody added by itself. The latest request counts. */
  requested(albumMbids: string[]): Map<string, string> {
    if (!albumMbids.length) return new Map();
    const rows = this.db
      .select({ albumMbid: requests.albumMbid, username: users.username, requestedBy: requests.requestedBy })
      .from(requests)
      .leftJoin(users, eq(requests.userId, users.id))
      .where(inArray(requests.albumMbid, [...new Set(albumMbids)]))
      .orderBy(requests.id)
      .all();
    // A removed user keeps their name on what they asked for, marked as removed so a
    // new account with the same name is never credited with it (user ids are not reused).
    return new Map(
      rows.map((r) => [
        r.albumMbid!,
        r.username ? `requested by ${r.username}` : r.requestedBy ? `requested by ${r.requestedBy} (removed)` : 'Requested in Offbeat',
      ]),
    );
  }

  private item(row: Download, source: string): ActivityItem {
    const base = {
      id: `download:${row.id}`,
      albumMbid: row.albumMbid,
      albumTitle: row.albumTitle,
      artistMbid: row.artistMbid,
      artistName: row.artistName,
      coverUrl: this.images.releaseGroupCover(row.albumMbid),
      source,
      reason: null,
      messages: [],
      progress: null,
      canRetry: false,
      canCancel: true,
      canImport: false,
    };
    const reasons = (row.error ?? '').split('\n').filter(Boolean);
    if (row.status === 'blocked') {
      return {
        ...base,
        state: 'import-blocked',
        detail: 'Downloaded, not imported',
        reason: reasons.length === 1 ? sentences(reasons) : 'Downloaded, but Offbeat would not import it by itself. See the details.',
        messages: reasons,
        canRetry: true,
        canImport: true,
      };
    }
    if (row.status === 'failed') {
      // Only a finished download has a path: that one failed at the import.
      const what = row.path ? 'This download could not be imported' : 'SABnzbd could not finish this download';
      const why = reasons.length ? `${what}: ${sentences(reasons)}` : `${what}.`;
      const next = this.searchedSince(row)
        ? 'Offbeat looked for another release and found none that is good enough.'
        : "Retry to look for another release, or choose one on the album's page.";
      return { ...base, state: 'failed', detail: 'Download failed', reason: `${why} ${next}`, messages: row.path ? reasons : [], canRetry: true };
    }
    if (row.status === 'completed') {
      return { ...base, state: 'importing', detail: this.waitingFor.get(row.id) ?? 'Importing into your library', canCancel: false };
    }
    const job = this.live.get(row.jobId);
    switch (job?.state) {
      case 'downloading': {
        const left = formatTimeLeft(job.timeLeft);
        const pct = `${Math.round((job.progress ?? 0) * 100)}%`;
        return { ...base, state: 'downloading', progress: job.progress, detail: [pct, left].filter(Boolean).join(', ') };
      }
      case 'paused':
        return { ...base, state: 'paused', progress: job.progress, detail: 'Paused in SABnzbd' };
      case 'processing':
        return { ...base, state: 'processing', detail: 'Checking and unpacking in SABnzbd', canCancel: false };
      default:
        return { ...base, state: 'queued', detail: 'Waiting in SABnzbd' };
    }
  }

  // Internals ------------------------------------------------------------------------

  private searchedSince(row: Download): boolean {
    const album = this.db.select({ at: musicAlbums.searchedAt }).from(musicAlbums).where(eq(musicAlbums.mbid, row.albumMbid)).get();
    return !!album?.at && !!row.finishedAt && album.at > row.finishedAt;
  }

  private failed(row: Download, reason: string | null) {
    if (!this.finish(row, { status: 'failed', error: reason }, () => {
      this.blocklist(row, reason ?? 'The download failed');
      this.record(row, 'failed', reason);
    })) return;
    this.emit({ type: 'failed', download: row, reason });
  }

  private finish(row: Download, change: Partial<Download>, also?: () => void): boolean {
    const moved = this.move(row, 'active', { ...change, finishedAt: new Date() }, also);
    this.live.delete(row.jobId);
    this.misses.delete(row.id);
    return moved;
  }

  /**
   * Changes a download that is still in the state it was read in. False when something else got
   * there first, so nothing is ever recorded or told twice.
   */
  private move(row: Download, from: Status, change: Partial<Download>, also?: () => void): boolean {
    const moved = this.db.transaction((tx) => {
      const { changes } = tx
        .update(downloads)
        .set(change)
        .where(and(eq(downloads.id, row.id), eq(downloads.status, from)) as SQL)
        .run();
      if (changes) also?.();
      return changes > 0;
    });
    if (moved) this.emit({ type: 'changed' });
    return moved;
  }

  private record(row: Download, event: 'imported' | 'upgraded' | 'failed', detail: string | null) {
    this.db
      .insert(musicHistory)
      .values({ event, albumMbid: row.albumMbid, albumTitle: row.albumTitle, artistMbid: row.artistMbid, artistName: row.artistName, downloadId: row.id, detail })
      .run();
  }

  private emit(event: DownloadEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.warn({ err: error }, 'Download listener failed');
      }
    }
  }
}

/** Reasons as running text, whether or not they end in a period themselves. */
export const sentences = (reasons: string[]) => reasons.map((text) => `${text.replace(/\.$/, '')}.`).join(' ');
