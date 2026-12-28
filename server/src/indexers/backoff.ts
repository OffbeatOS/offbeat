import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';
import { IndexerLimited } from './source.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_GUESS_MS = 6 * HOUR_MS;
/** A longer wait than this is taken for a mistake. */
const MAX_ASKED_MS = 24 * HOUR_MS;

/** Searching and downloading have limits of their own. */
export type Scope = 'search' | 'download';

const pauseSchema = z.object({
  until: z.number(),
  reason: z.string(),
  /** The indexer asked for it, so nothing overrides it. */
  limit: z.boolean(),
  /** Failures in a row. */
  times: z.number(),
});
export type Pause = z.infer<typeof pauseSchema>;

const stateSchema = z.record(
  z.string(),
  z.object({
    search: pauseSchema.optional(),
    download: pauseSchema.optional(),
    /** Ids of the posts in its last answer to the new-post check. */
    seen: z.array(z.string()).default([]),
  }),
);
type State = z.infer<typeof stateSchema>;
const KEY = 'indexer-state';

/**
 * What Offbeat remembers about each source between requests: whether to leave it alone for a
 * while, and where the last check for new posts ended. Kept in the database, so a restart
 * neither forgets a daily limit nor reads the same posts again.
 */
export class SourceState {
  private readonly state: State;

  constructor(private readonly settings: SettingsStore) {
    this.state = settings.get(KEY, stateSchema.catch({})) ?? {};
  }

  paused(key: string, scope: Scope, now = Date.now()): Pause | null {
    const pause = this.state[key]?.[scope];
    return pause && pause.until > now ? pause : null;
  }

  succeeded(key: string, scope: Scope) {
    const entry = this.state[key];
    if (!entry?.[scope]) return;
    delete entry[scope];
    this.save();
  }

  /** A limit always pauses. Anything else does from the second time in a row, since one failure means little. */
  failed(key: string, scope: Scope, error: Error, now = Date.now()) {
    const limit = error instanceof IndexerLimited;
    // A file that cannot be fetched says nothing about the next one.
    if (scope === 'download' && !limit) return;
    const times = (this.state[key]?.[scope]?.times ?? 0) + 1;
    const guess = (start: number, step: number) => Math.min(MAX_GUESS_MS, start * 2 ** Math.min(step, 16));
    let wait = times === 1 ? 0 : guess(5 * MINUTE_MS, times - 2);
    if (limit) {
      wait = 'retryAfterMs' in error.wait ? Math.min(MAX_ASKED_MS, Math.max(MINUTE_MS, error.wait.retryAfterMs)) : guess(error.wait.startMs, times - 1);
    }
    this.entry(key)[scope] = { until: now + wait, reason: error.message, limit, times };
    this.save();
  }

  seen(key: string): ReadonlySet<string> {
    return new Set(this.state[key]?.seen);
  }

  remember(key: string, ids: string[]) {
    this.entry(key).seen = ids;
    this.save();
  }

  /** Its settings changed, so the old trouble may be over. */
  resume(key: string) {
    const entry = this.state[key];
    if (!entry) return;
    delete entry.search;
    delete entry.download;
    this.save();
  }

  forget(key: string) {
    if (!this.state[key]) return;
    delete this.state[key];
    this.save();
  }

  private entry(key: string) {
    return (this.state[key] ??= { seen: [] });
  }

  private save() {
    this.settings.set(KEY, this.state, { encrypted: false });
  }
}
