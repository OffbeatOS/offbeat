import type { FileJob } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { Blocked, StepFailed } from './changes.js';
import { plainReason } from './importer.js';
import { errorCode, reasonFor } from './paths.js';

/** Files named in the answer. A whole library can be left out for one reason. */
const MAX_NAMED = 100;

/** Trouble that is about the file at hand, like one another program holds open. Others can go on. */
const ONE_FILE = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'ETXTBSY', 'ENAMETOOLONG']);

/** Why this file has to stay as it is, or null when the trouble is with the disk, so there is no point in going on. */
export function aboutOneFile(error: unknown): string | null {
  if (error instanceof StepFailed) return ONE_FILE.has(errorCode(error.cause) ?? '') ? plainReason(error) : null;
  return ONE_FILE.has(errorCode(error) ?? '') ? reasonFor(error) : null;
}

/** How a long change says how far it is. */
export interface Progress {
  total(files: number): void;
  done(files: number): void;
  /** A file that stays as it was. It counts as done. */
  leave(path: string, problem: string): void;
  /** Whether to end after what is being done now. */
  stopping(): boolean;
}

/**
 * Changes to many files take longer than a browser waits, so they go on after
 * the request that started them. Each is made of small changes that are
 * complete by themselves: stopping, failing, or a restart keeps those that were done.
 */
export class FileJobs {
  private job: FileJob | null = null;
  private stopping = false;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly log: FastifyBaseLogger) {}

  current(): FileJob | null {
    return this.job && { ...this.job, left: [...this.job.left] };
  }

  /** Starts it and returns. One runs at a time. */
  start(kind: FileJob['kind'], mbid: string, work: (progress: Progress) => Promise<void>): FileJob {
    if (this.job?.state === 'running') throw new Blocked(['Offbeat is still busy with another change to your music files. Try again when that is done.']);
    const job: FileJob = { kind, mbid, state: 'running', done: 0, total: 0, left: [], leftOut: 0, error: null };
    this.job = job;
    this.stopping = false;
    this.running = work({
      total: (files) => (job.total = files),
      done: (files) => (job.done += files),
      leave: (path, problem) => {
        job.done++;
        job.leftOut++;
        if (job.left.length < MAX_NAMED) job.left.push({ path, problem });
      },
      stopping: () => this.stopping,
    }).then(
      () => {
        job.state = this.stopping && job.done < job.total ? 'stopped' : 'done';
      },
      (error: unknown) => {
        job.state = 'failed';
        job.error = error instanceof Blocked ? error.message : plainReason(error);
        if (!(error instanceof Blocked)) this.log.warn({ err: error instanceof StepFailed ? error.cause : error, kind, mbid }, 'A change to the music files ended early');
      },
    );
    return this.current()!;
  }

  /** Ends it after what is being done now. */
  stop(): void {
    this.stopping = true;
  }

  /** When nothing runs any more (for tests). */
  finished(): Promise<void> {
    return this.running;
  }
}
