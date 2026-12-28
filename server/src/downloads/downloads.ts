import type { ActivityItem, CompletedItem } from '@offbeat/shared';
import { type SQL, and, desc, eq, gte, inArray, ne } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { formatTimeLeft } from '../activity/mapping.js';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { downloads, users } from '../db/schema.js';
import type { Finder } from '../finder/finder.js';
import { type SabnzbdClient, SabnzbdError, type SabnzbdJob } from '../integrations/sabnzbd/client.js';
import type { ImageUrls } from '../library/image-urls.js';

type Row = typeof downloads.$inferSelect & { username: string | null };

/** SABnzbd can lose sight of a job for a moment as it moves to the history; only believe it after this many polls. */
const MISSES_UNTIL_GONE = 3;
const COMPLETED_DAYS = 14;
const MAX_COMPLETED = 20;

export interface DownloadActivity {
  attention: ActivityItem[];
  inProgress: ActivityItem[];
  completed: CompletedItem[];
}

/**
 * Downloads Offbeat started itself: sends a release to SABnzbd, and follows it
 * until it is done. Each one is recorded, so following survives a restart.
 */
export class Downloads {
  /** What SABnzbd last said about each job. */
  private readonly live = new Map<string, SabnzbdJob>();
  private readonly misses = new Map<number, number>();
  /** Albums being sent right now, so a double click cannot download twice. */
  private readonly sending = new Set<string>();
  /** Set when SABnzbd could not be asked on the last refresh. */
  error: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly sabnzbd: () => { client: SabnzbdClient; category: string } | null,
    private readonly finder: Finder,
    private readonly images: ImageUrls,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Sends one of the releases Find Releases showed for this album to SABnzbd. */
  async start(albumMbid: string, releaseId: string, user: { id: number; username: string } | null): Promise<void> {
    const sabnzbd = this.sabnzbd();
    if (!sabnzbd) throw new HttpError(409, 'Connect SABnzbd in Settings, Integrations first');
    const active = this.db
      .select({ id: downloads.id })
      .from(downloads)
      .where(and(eq(downloads.albumMbid, albumMbid), eq(downloads.status, 'active')))
      .get();
    if (active || this.sending.has(albumMbid)) {
      throw new HttpError(409, 'This album is already downloading. Cancel that in Activity first to choose another release.');
    }
    this.sending.add(albumMbid);
    try {
      const { album, release, nzb } = await this.finder.nzb(albumMbid, releaseId);
      const jobId = await sabnzbd.client.add(nzb, release.title, sabnzbd.category);
      this.db.transaction((tx) => {
        // A new try replaces the failure it answers.
        tx.update(downloads)
          .set({ status: 'dismissed' })
          .where(and(eq(downloads.albumMbid, albumMbid), eq(downloads.status, 'failed')))
          .run();
        tx.insert(downloads)
          .values({
            jobId,
            albumMbid,
            albumTitle: album.title,
            artistMbid: album.artistMbid,
            artistName: album.artistName,
            releaseTitle: release.title,
            indexer: release.indexer,
            quality: release.quality,
            userId: user?.id ?? null,
            requestedBy: user?.username ?? null,
          })
          .run();
      });
      this.log.info({ albumMbid, jobId, indexer: release.indexer }, 'Sent a release to SABnzbd');
    } finally {
      this.sending.delete(albumMbid);
    }
  }

  /** Asks SABnzbd about everything still going. Never throws: trouble ends up in `error`. */
  async refresh(): Promise<void> {
    try {
      this.error = null;
      const sabnzbd = this.sabnzbd();
      const active = this.db.select().from(downloads).where(eq(downloads.status, 'active')).all();
      if (!sabnzbd || !active.length) return;
      const jobs = new Map((await sabnzbd.client.jobs(active.map((d) => d.jobId))).map((job) => [job.id, job]));
      for (const row of active) {
        const job = jobs.get(row.jobId);
        if (!job) {
          const misses = (this.misses.get(row.id) ?? 0) + 1;
          this.misses.set(row.id, misses);
          if (misses >= MISSES_UNTIL_GONE) this.finish(row.id, row.jobId, { status: 'removed' });
          continue;
        }
        this.misses.delete(row.id);
        this.live.set(row.jobId, job);
        if (job.state === 'completed') this.finish(row.id, row.jobId, { status: 'completed', path: job.path });
        else if (job.state === 'failed') this.finish(row.id, row.jobId, { status: 'failed', error: job.error });
      }
    } catch (error) {
      this.error = error instanceof SabnzbdError ? error.message : 'Could not load downloads from SABnzbd';
      this.log.warn({ err: error }, 'Could not refresh downloads');
    }
  }

  /** Lidarr imported these from SABnzbd, so they are its news to tell now. */
  noticeImported(jobIds: string[]) {
    if (!jobIds.length) return;
    this.db
      .update(downloads)
      .set({ status: 'imported' })
      .where(and(inArray(downloads.jobId, jobIds), ne(downloads.status, 'imported')))
      .run();
  }

  /** Stops a download that is still going, or clears one that failed. */
  async remove(id: number): Promise<boolean> {
    const row = this.db.select().from(downloads).where(eq(downloads.id, id)).get();
    if (row?.status === 'failed') {
      this.db.update(downloads).set({ status: 'dismissed' }).where(eq(downloads.id, id)).run();
      return true;
    }
    if (row?.status !== 'active') return false;
    const sabnzbd = this.sabnzbd();
    if (!sabnzbd) throw new HttpError(409, 'Connect SABnzbd in Settings, Integrations first');
    await sabnzbd.client.remove(row.jobId);
    this.finish(row.id, row.jobId, { status: 'removed' });
    return true;
  }

  /** Who asked for each job, for the ones Lidarr is showing instead. */
  sources(jobIds: string[]): Map<string, string> {
    if (!jobIds.length) return new Map();
    return new Map(this.rows(inArray(downloads.jobId, jobIds)).map((row) => [row.jobId, sourceOf(row)]));
  }

  /** What Activity shows, leaving out jobs Lidarr is already showing. */
  activity(shownByLidarr: ReadonlySet<string>): DownloadActivity {
    const rows = this.rows(inArray(downloads.status, ['active', 'failed'])).filter((row) => !shownByLidarr.has(row.jobId));
    const since = new Date(Date.now() - COMPLETED_DAYS * 86_400_000);
    const done = this.rows(and(eq(downloads.status, 'completed'), gte(downloads.finishedAt, since))).filter(
      (row) => !shownByLidarr.has(row.jobId),
    );
    const connected = !!this.sabnzbd();
    return {
      attention: rows.filter((row) => row.status === 'failed').map((row) => this.item(row)),
      // With SABnzbd disconnected there is nobody to ask, so nothing to say about these.
      inProgress: connected ? rows.filter((row) => row.status === 'active').map((row) => this.item(row)) : [],
      completed: done.slice(0, MAX_COMPLETED).map((row) => ({
        id: `download:${row.id}`,
        outcome: 'downloaded',
        albumMbid: row.albumMbid,
        albumTitle: row.albumTitle,
        artistMbid: row.artistMbid,
        artistName: row.artistName,
        coverUrl: this.images.releaseGroupCover(row.albumMbid),
        date: (row.finishedAt ?? row.createdAt).toISOString(),
        source: sourceOf(row),
      })),
    };
  }

  private rows(where: SQL | undefined): Row[] {
    return this.db
      .select()
      .from(downloads)
      .leftJoin(users, eq(downloads.userId, users.id))
      .where(where)
      .orderBy(desc(downloads.finishedAt), desc(downloads.id))
      .all()
      .map((row) => ({ ...row.downloads, username: row.users?.username ?? null }));
  }

  private finish(id: number, jobId: string, change: Partial<typeof downloads.$inferInsert>) {
    // Only from active: Lidarr may have imported it while SABnzbd was being asked.
    this.db
      .update(downloads)
      .set({ ...change, finishedAt: new Date() })
      .where(and(eq(downloads.id, id), eq(downloads.status, 'active')))
      .run();
    this.live.delete(jobId);
    this.misses.delete(id);
  }

  private item(row: Row): ActivityItem {
    const base = {
      id: `download:${row.id}`,
      albumMbid: row.albumMbid,
      albumTitle: row.albumTitle,
      artistMbid: row.artistMbid,
      artistName: row.artistName,
      coverUrl: this.images.releaseGroupCover(row.albumMbid),
      source: sourceOf(row),
      reason: null,
      messages: [],
      progress: null,
      canRetry: false,
      canCancel: true,
      lidarrLink: null,
    };
    if (row.status === 'failed') {
      const why = row.error ? `SABnzbd could not finish this download: ${row.error.replace(/\.$/, '')}.` : 'SABnzbd could not finish this download.';
      return { ...base, state: 'failed', detail: 'Download failed', reason: `${why} Choose another release on the album's page.` };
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
}

function sourceOf(row: Row): string {
  if (row.username) return `requested by ${row.username}`;
  return row.requestedBy ? `requested by ${row.requestedBy} (removed)` : 'Requested in Offbeat';
}
