import type { PathMap } from '@offbeat/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { downloads } from '../db/schema.js';
import { DownloadClientError, type DownloadJob } from './client.js';
import type { ConnectedClient, DownloadClients } from './clients.js';
import { type Download, type Downloads, isOurs } from './downloads.js';

const EVERY_MS = 10 * 60_000;
/** Only believe that a torrent is gone after this many looks. */
const MISSES_UNTIL_GONE = 3;

/**
 * Takes torrents out of their client once they were shared enough, for clients set up that way.
 * Their files go with them: the library has its own copy, or its own name for the same file. Only
 * ones Offbeat added, whose import is done, and that are where they were then.
 */
export class Seeding {
  private readonly misses = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    private readonly clients: DownloadClients,
    private readonly downloads: Pick<Downloads, 'takeOut' | 'markCleared'>,
    /** Whether a finished download can be seen, and is nowhere near the library. */
    private readonly isApart: (remote: string, pathMap: PathMap | null) => Promise<boolean>,
    private readonly log: FastifyBaseLogger,
  ) {}

  start() {
    this.timer = setInterval(() => void this.run(), EVERY_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** One look at everything that is still shared. Never throws. */
  run(): Promise<void> {
    this.running ??= this.look()
      // During shutdown the database can close under it.
      .catch((error: unknown) => this.log.warn({ err: error }, 'Could not look at shared torrents'))
      .finally(() => (this.running = null));
    return this.running;
  }

  private async look() {
    const rows = this.db
      .select()
      .from(downloads)
      .where(and(eq(downloads.protocol, 'torrent'), eq(downloads.status, 'imported'), isNull(downloads.clearedAt)))
      .all();
    if (!rows.length) return;
    for (const client of this.clients.all().values()) {
      const mine = rows.filter((row) => row.clientId === client.id);
      if (!mine.length || !client.torrents?.seeding) continue;
      try {
        const jobs = new Map((await client.client.jobs([...new Set(mine.map((row) => row.jobId))])).map((job) => [job.id, job]));
        for (const row of mine) await this.consider(client, row, jobs.get(row.jobId));
      } catch (error) {
        if (!(error instanceof DownloadClientError)) throw error;
        this.log.warn({ client: client.name, reason: error.message }, 'Could not look at the torrents a client shares');
      }
    }
  }

  private async consider(client: ConnectedClient, row: Download, job: DownloadJob | undefined) {
    if (!job) {
      const misses = (this.misses.get(row.id) ?? 0) + 1;
      this.misses.set(row.id, misses);
      // Someone took it out there. If it ever comes back, it is theirs.
      if (misses >= MISSES_UNTIL_GONE) this.downloads.markCleared(row);
      return;
    }
    this.misses.delete(row.id);
    if (!isOurs(row, job)) return this.downloads.markCleared(row);
    const { ratio, hours } = client.torrents!.seeding!;
    const { sharing } = job;
    const enough = (ratio !== null && (sharing?.ratio ?? -1) >= ratio) || (hours !== null && (sharing?.seconds ?? -1) >= hours * 3600);
    // Moved since, by a person: then they have plans for those files.
    if (!enough || job.state !== 'completed' || !row.path || job.path !== row.path) return;
    if (!(await this.isApart(row.path, client.pathMap))) return;
    if (await this.downloads.takeOut(row)) this.log.info({ downloadId: row.id, client: client.name }, 'Removed a torrent that was shared enough');
  }
}
