import type { IndexerView } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';
import type { Pause } from './backoff.js';

const KEY = 'indexers';

const storedIndexerSchema = z.object({
  id: z.string(),
  /** The API it speaks: Newznab for Usenet, Torznab for torrents. */
  kind: z.enum(['newznab', 'torznab']),
  name: z.string(),
  url: z.string(),
  /** Empty for a Torznab service that needs none. */
  apiKey: z.string(),
  categories: z.array(z.number()),
  enabled: z.boolean(),
  priority: z.number(),
});
/** Stored encrypted; only `toIndexerView` output may reach the browser. */
export type StoredIndexer = z.infer<typeof storedIndexerSchema>;

export const loadIndexers = (store: SettingsStore): StoredIndexer[] => store.get(KEY, z.array(storedIndexerSchema)) ?? [];
export const saveIndexers = (store: SettingsStore, value: StoredIndexer[]) => store.set(KEY, value, { encrypted: true });

export const newIndexerId = () => randomBytes(6).toString('hex');
/** The same for both kinds: ids are never used twice. */
export const sourceKey = (id: string) => `newznab:${id}`;

export function toIndexerView({ apiKey, ...indexer }: StoredIndexer, pause: Pause | null): IndexerView {
  return {
    ...indexer,
    keyEnding: apiKey.slice(-4),
    paused: pause ? { until: new Date(pause.until).toISOString(), reason: pause.reason } : null,
  };
}
