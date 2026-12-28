import type { SabnzbdSettingsView } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../../settings/store.js';
import { SabnzbdClient } from './client.js';

const KEY = 'sabnzbd';

/** Stored encrypted; only `toSabnzbdView` output may reach the browser. */
const storedSabnzbdSchema = z.object({ url: z.string(), apiKey: z.string(), category: z.string() });
export type StoredSabnzbd = z.infer<typeof storedSabnzbdSchema>;

export const loadSabnzbd = (store: SettingsStore) => store.get(KEY, storedSabnzbdSchema);
export const saveSabnzbd = (store: SettingsStore, value: StoredSabnzbd) => store.set(KEY, value, { encrypted: true });
export const clearSabnzbd = (store: SettingsStore) => store.delete(KEY);

export function toSabnzbdView(settings: StoredSabnzbd | null): SabnzbdSettingsView {
  return {
    configured: !!settings,
    url: settings?.url ?? null,
    keyEnding: settings ? settings.apiKey.slice(-4) : null,
    category: settings?.category ?? null,
  };
}

/** The saved SABnzbd and the category to file downloads under, or null when it is not connected. */
export function sabnzbdFor(store: SettingsStore, timeoutMs?: number): { client: SabnzbdClient; category: string } | null {
  const settings = loadSabnzbd(store);
  return settings ? { client: new SabnzbdClient({ ...settings, timeoutMs }), category: settings.category } : null;
}
