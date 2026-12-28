import type { LibraryOptions, ReleaseQuality } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';

export const QUALITIES = ['lossless-hires', 'lossless', 'mp3-320', 'mp3-v0', 'lossy', 'unknown'] as const satisfies readonly ReleaseQuality[];
export const DEFAULT_NAMING = '{artist}/{album} ({year})/{disc}{track:00} - {title}';

const quality = z.enum(QUALITIES);
export const libraryOptionsSchema = z.object({
  monitorArtists: z.boolean().default(true),
  monitorAlbums: z.enum(['all', 'latest', 'future']).default('all'),
  searchOnAdd: z.boolean().default(true),
  searchAutomatically: z.boolean().default(true),
  qualities: z.array(quality).min(1).default(['lossless', 'lossless-hires', 'mp3-320', 'mp3-v0']),
  upgradeUntil: quality.nullable().default('lossless'),
  naming: z.string().min(1).max(300).default(DEFAULT_NAMING),
  recycleFolder: z.string().nullable().default(null),
});

const downloadPathSchema = z.object({ remote: z.string(), local: z.string() });

export const loadLibraryOptions = (store: SettingsStore): LibraryOptions =>
  store.get('library', libraryOptionsSchema) ?? libraryOptionsSchema.parse({});
export const saveLibraryOptions = (store: SettingsStore, value: LibraryOptions) => store.set('library', value, { encrypted: false });

export const loadDownloadPath = (store: SettingsStore) => store.get('download-path', downloadPathSchema);
export const saveDownloadPath = (store: SettingsStore, value: { remote: string; local: string } | null) =>
  value ? store.set('download-path', value, { encrypted: false }) : store.delete('download-path');
