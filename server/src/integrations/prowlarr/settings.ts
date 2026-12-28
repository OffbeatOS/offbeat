import type { ProwlarrSettingsView } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../../settings/store.js';
import { ProwlarrClient } from './client.js';

const KEY = 'prowlarr';

/** Stored encrypted; only `toProwlarrView` output may reach the browser. */
const storedProwlarrSchema = z.object({ url: z.string(), apiKey: z.string() });
export type StoredProwlarr = z.infer<typeof storedProwlarrSchema>;

export const loadProwlarr = (store: SettingsStore) => store.get(KEY, storedProwlarrSchema);
export const saveProwlarr = (store: SettingsStore, value: StoredProwlarr) => store.set(KEY, value, { encrypted: true });
export const clearProwlarr = (store: SettingsStore) => store.delete(KEY);

export function toProwlarrView(settings: StoredProwlarr | null): ProwlarrSettingsView {
  return { configured: !!settings, url: settings?.url ?? null, keyEnding: settings ? settings.apiKey.slice(-4) : null };
}

/** A client for the saved Prowlarr, or null when it is not connected. */
export function prowlarrClientFor(store: SettingsStore, timeoutMs?: number): ProwlarrClient | null {
  const settings = loadProwlarr(store);
  return settings ? new ProwlarrClient({ ...settings, timeoutMs }) : null;
}
