import type { ListExclusion } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';

const KEY = 'lists-exclusions';
const schema = z.array(
  z.object({
    kind: z.enum(['artist', 'album']),
    mbid: z.string(),
    name: z.string(),
    artistName: z.string().nullable(),
    reason: z.enum(['removed', 'excluded']),
    at: z.string(),
  }),
);

/** Artists and albums that no list adds: somebody took them out of the library, or said no to them. */
export class Exclusions {
  constructor(private readonly settings: SettingsStore) {}

  all(): ListExclusion[] {
    return this.settings.get(KEY, schema) ?? [];
  }

  /** The latest first. Something excluded by hand stays that when it is removed too. */
  add(item: Omit<ListExclusion, 'at'>) {
    const now = this.all();
    if (item.reason === 'removed' && now.some((e) => e.mbid === item.mbid && e.reason === 'excluded')) return;
    this.save([{ ...item, at: new Date().toISOString() }, ...now.filter((e) => e.mbid !== item.mbid)]);
  }

  /** False when it was not there. */
  remove(mbid: string): boolean {
    const now = this.all();
    const left = now.filter((e) => e.mbid !== mbid);
    if (left.length < now.length) this.save(left);
    return left.length < now.length;
  }

  private save(items: ListExclusion[]) {
    this.settings.set(KEY, items, { encrypted: false });
  }
}
