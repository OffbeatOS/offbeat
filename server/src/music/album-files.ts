import type { LibraryOptions, ReleaseQuality } from '@offbeat/shared';
import { count, eq, max } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { musicFiles, musicTracks } from '../db/schema.js';
import { type AlbumFiles, worstQuality } from './pick.js';

/** The files of an album, before anyone's order of qualities is applied to them. */
export interface OnDisk {
  /** Tracks with a file, and in total (0 until the track list is loaded). */
  there: number;
  total: number;
  qualities: ReleaseQuality[];
  /** When the newest file was added, in milliseconds. */
  newest: number;
}

/** What there is of one album, or of all. Albums with neither tracks nor files are left out. */
export function onDisk(db: Db, albumId: number | null = null): Map<number, OnDisk> {
  const found = new Map<number, OnDisk>();
  const entry = (id: number) => {
    const known = found.get(id) ?? { there: 0, total: 0, qualities: [], newest: 0 };
    found.set(id, known);
    return known;
  };
  for (const row of db
    .select({ albumId: musicTracks.albumId, total: count(), there: count(musicTracks.fileId) })
    .from(musicTracks)
    .where(albumId === null ? undefined : eq(musicTracks.albumId, albumId))
    .groupBy(musicTracks.albumId)
    .all()) {
    Object.assign(entry(row.albumId), { there: row.there, total: row.total });
  }
  for (const row of db
    .select({ albumId: musicFiles.albumId, quality: musicFiles.quality, newest: max(musicFiles.addedAt) })
    .from(musicFiles)
    .where(albumId === null ? undefined : eq(musicFiles.albumId, albumId))
    .groupBy(musicFiles.albumId, musicFiles.quality)
    .all()) {
    if (row.albumId === null) continue;
    const album = entry(row.albumId);
    album.qualities.push(row.quality as ReleaseQuality);
    album.newest = Math.max(album.newest, row.newest?.getTime() ?? 0);
  }
  return found;
}

/** The same, judged by the qualities that count for this album's artist. */
export const judgedBy = (disk: OnDisk | undefined, { qualities }: Pick<LibraryOptions, 'qualities'>): AlbumFiles => ({
  missing: !disk?.qualities.length || disk.there < disk.total,
  quality: worstQuality(disk?.qualities ?? [], qualities),
});
