import type { LibraryOptions, ReleaseQuality } from '@offbeat/shared';
import { z } from 'zod';
import type { SettingsStore } from '../settings/store.js';

export const QUALITIES = ['lossless-hires', 'lossless', 'mp3-320', 'mp3-v0', 'lossy', 'unknown'] as const satisfies readonly ReleaseQuality[];
export const DEFAULT_NAMING = '{artist}/{album} ({year})/{disc}{track:00} - {title}';

const quality = z.enum(QUALITIES);
const fields = {
  monitorArtists: z.boolean(),
  monitorAlbums: z.enum(['all', 'latest', 'future']),
  searchOnAdd: z.boolean(),
  searchAutomatically: z.boolean(),
  qualities: z.array(quality).min(1, 'choose at least one quality'),
  upgradeUntil: quality.nullable(),
  naming: z.string().min(1).max(300),
  recycleFolder: z.string().nullable(),
  writeTags: z.boolean(),
  writeCovers: z.boolean(),
};

export const libraryOptionsSchema = z.object({
  monitorArtists: fields.monitorArtists.default(true),
  monitorAlbums: fields.monitorAlbums.default('all'),
  searchOnAdd: fields.searchOnAdd.default(true),
  searchAutomatically: fields.searchAutomatically.default(true),
  qualities: fields.qualities.default(['lossless', 'lossless-hires', 'mp3-320', 'mp3-v0']),
  upgradeUntil: fields.upgradeUntil.default('lossless'),
  naming: fields.naming.default(DEFAULT_NAMING),
  recycleFolder: fields.recycleFolder.default(null),
  writeTags: fields.writeTags.default(false),
  writeCovers: fields.writeCovers.default(true),
});
/** A change to some of the options. It has no defaults, so what is left out stays as it was. */
export const libraryOptionsChangeSchema = z.object(fields).partial();

const downloadPathSchema = z.object({ remote: z.string(), local: z.string() });

export const loadLibraryOptions = (store: SettingsStore): LibraryOptions =>
  store.get('library', libraryOptionsSchema) ?? libraryOptionsSchema.parse({});
export const saveLibraryOptions = (store: SettingsStore, value: LibraryOptions) => store.set('library', value, { encrypted: false });

export const loadDownloadPath = (store: SettingsStore) => store.get('download-path', downloadPathSchema);
export const saveDownloadPath = (store: SettingsStore, value: { remote: string; local: string } | null) =>
  value ? store.set('download-path', value, { encrypted: false }) : store.delete('download-path');
