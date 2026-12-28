import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';
import type { DownloadJob } from './client.js';

const KEY = 'downloads-stalled';
const schema = z.record(z.string(), z.object({ since: z.number(), progress: z.number() }));
/** Less than this much more is no real progress. */
const STEP = 0.0005;

/**
 * Since when torrents have been getting nothing. Kept in the settings, so a restart does not start
 * the wait again.
 */
export class Stalled {
  /** Since when this run has seen each one stalled, without a break in the client's answers. */
  private readonly watched = new Map<number, number>();

  constructor(private readonly settings: SettingsStore) {}

  /** Takes in what a client says about a download now. */
  note(id: number, { state, progress }: DownloadJob) {
    const now = Date.now();
    const entry = this.entries()[id];
    const moved = !!entry && (progress ?? 0) > entry.progress + STEP;
    if (state === 'stalled') {
      if (!entry || moved) this.set(id, { since: now, progress: progress ?? 0 });
      if (moved || !this.watched.has(id)) this.watched.set(id, now);
      return;
    }
    // A trickle that leads nowhere does not count as progress. Being paused, or waiting for a turn, is nobody's fault.
    if (state !== 'downloading' || moved) this.forget(id);
  }

  since(id: number): number | null {
    return this.entries()[id]?.since ?? null;
  }

  /** How long it has been stalled, as far as that is sure: a client that was away proves nothing. */
  isOver(id: number, limitMs: number, watchedMs: number): boolean {
    const [since, watched] = [this.since(id), this.watched.get(id)];
    return since !== null && watched !== undefined && Date.now() - since >= limitMs && Date.now() - watched >= watchedMs;
  }

  /** Its client did not answer. */
  lostSight(id: number) {
    this.watched.delete(id);
  }

  forget(id: number) {
    this.watched.delete(id);
    if (this.entries()[id]) this.set(id, null);
  }

  private entries() {
    return this.settings.get(KEY, schema) ?? {};
  }

  private set(id: number, entry: { since: number; progress: number } | null) {
    const { [id]: _, ...others } = this.entries();
    const next = entry ? { ...others, [id]: entry } : others;
    if (Object.keys(next).length) this.settings.set(KEY, next, { encrypted: false });
    else this.settings.delete(KEY);
  }
}
