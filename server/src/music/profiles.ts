import type { LibraryOptions, QualityProfile, QualityProfileRequest, ReleaseQuality } from '@offbeat/shared';
import { count, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { musicArtists, qualityProfiles } from '../db/schema.js';
import type { SettingsStore } from '../settings/store.js';
import { QUALITIES, loadLibraryOptions } from './options.js';

type Row = typeof qualityProfiles.$inferSelect;

/** What is stored, without anything a later version may have dropped. */
function parsed(row: Row): Pick<LibraryOptions, 'qualities' | 'upgradeUntil'> {
  const known = (quality: unknown): quality is ReleaseQuality => (QUALITIES as readonly unknown[]).includes(quality);
  return {
    qualities: (JSON.parse(row.qualities) as unknown[]).filter(known),
    upgradeUntil: known(row.upgradeUntil) ? row.upgradeUntil : null,
  };
}

/** The library options as they are for artists with each profile, read once: for going through many albums. */
export function optionsByProfile(db: Db, settings: SettingsStore): (profileId: number | null) => LibraryOptions {
  const defaults = loadLibraryOptions(settings);
  const profiles = new Map(
    db
      .select()
      .from(qualityProfiles)
      .all()
      .map((row): [number, LibraryOptions] => [row.id, { ...defaults, ...parsed(row) }])
      // One that accepts nothing would stop everything; the defaults are the safer reading.
      .filter(([, options]) => options.qualities.length > 0),
  );
  return (profileId) => (profileId === null ? defaults : (profiles.get(profileId) ?? defaults));
}

/** The library options as they are for one artist (music_artists.id): with their quality profile, when they have one. */
export function optionsForArtist(db: Db, settings: SettingsStore, artistId: number): LibraryOptions {
  const artist = db.select({ profileId: musicArtists.profileId }).from(musicArtists).where(eq(musicArtists.id, artistId)).get();
  return optionsByProfile(db, settings)(artist?.profileId ?? null);
}

export function listProfiles(db: Db): QualityProfile[] {
  const users = new Map(
    db
      .select({ id: musicArtists.profileId, artists: count() })
      .from(musicArtists)
      .where(isNotNull(musicArtists.profileId))
      .groupBy(musicArtists.profileId)
      .all()
      .map((row) => [row.id, row.artists]),
  );
  return db
    .select()
    .from(qualityProfiles)
    .all()
    .map((row) => ({ id: row.id, name: row.name, ...parsed(row), artists: users.get(row.id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const hasProfile = (db: Db, id: number): boolean => !!db.select({ id: qualityProfiles.id }).from(qualityProfiles).where(eq(qualityProfiles.id, id)).get();

/** Creates a profile, or changes the one with this id. Answers with its id, or null when there is no such profile. */
export function saveProfile(db: Db, id: number | null, { name, qualities, upgradeUntil }: QualityProfileRequest): number | null {
  const values = { name, qualities: JSON.stringify(qualities), upgradeUntil };
  const saved =
    id === null
      ? db.insert(qualityProfiles).values(values).returning({ id: qualityProfiles.id }).get()
      : db.update(qualityProfiles).set(values).where(eq(qualityProfiles.id, id)).returning({ id: qualityProfiles.id }).get();
  return saved?.id ?? null;
}

/**
 * Its artists go back to the qualities in Settings, Library. Done by hand: the column was added
 * by a migration without the ON DELETE rule that schema.ts gives it.
 */
export function deleteProfile(db: Db, id: number): boolean {
  return db.transaction((tx) => {
    tx.update(musicArtists).set({ profileId: null }).where(eq(musicArtists.profileId, id)).run();
    return tx.delete(qualityProfiles).where(eq(qualityProfiles.id, id)).run().changes > 0;
  });
}
