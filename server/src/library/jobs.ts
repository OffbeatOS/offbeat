import type { Db } from '../db/index.js';
import { jobs } from '../db/schema.js';

/** Work Offbeat does by itself. `new-posts` is recorded by `indexers/new-posts.ts`. */
export type JobName = 'metadata' | 'album-searches' | 'new-posts' | 'discovery' | 'release-check' | 'lists';

/** For trouble whose message may hold an address or a key: those stay in the log. */
export const SEE_LOG = 'It went wrong. The server log says more.';

/** Notes that a job ran, for Settings, About. `error` is written for people, and null when all went well. */
export function recordJob(db: Db, name: JobName, error: string | null) {
  // A job can end after Offbeat was told to stop.
  if (!db.$client.open) return;
  const now = new Date();
  const row = { lastRunAt: now, error, ...(error ? {} : { lastSuccessAt: now }) };
  db.insert(jobs).values({ name, ...row }).onConflictDoUpdate({ target: jobs.name, set: row }).run();
}
