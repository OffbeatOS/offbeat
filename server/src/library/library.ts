import type { LibraryArtist, LibraryResponse, LibrarySync, ReleaseStatus, ScanStatus } from '@offbeat/shared';
import { type SQL, eq, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { albumStatus, releaseType } from '../catalog/releases.js';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists } from '../db/schema.js';
import type { MusicAlbum, MusicArtist } from '../music/contracts.js';

/** An album with how many of its tracks have a file, and how many there are (0 until its track list is loaded). */
export type LibraryAlbum = MusicAlbum & { files: number; total: number };

/** The library as the database has it. */
export class Library {
  constructor(
    private readonly db: Db,
    /** The scan of the music folders, when there is one, for `sync` in GET /library. */
    private readonly scan: () => ScanStatus | null = () => null,
  ) {}

  read(): LibraryResponse {
    // The same rule as releaseType and SHOWN_TYPES, in SQL: parsing every album of a large library takes too long.
    const albums = this.db.all<{ artistId: number; albums: number; missing: number }>(sql`
      SELECT a.artist_id AS artistId,
        SUM(f.album_id IS NOT NULL OR a.secondary_types LIKE '%"Compilation"%' OR (a.type IN ('Album', 'EP') AND a.secondary_types = '[]')) AS albums,
        SUM(a.monitored AND f.album_id IS NULL AND (a.release_date IS NULL OR a.release_date <= date('now'))) AS missing
      FROM music_albums a
      LEFT JOIN (SELECT DISTINCT album_id FROM music_files WHERE album_id IS NOT NULL) f ON f.album_id = a.id
      GROUP BY a.artist_id`);
    const sizes = this.db.all<{ artistId: number; bytes: number }>(sql`
      SELECT artist_id AS artistId, SUM(size) AS bytes FROM music_files WHERE artist_id IS NOT NULL GROUP BY artist_id`);
    const albumsOf = new Map(albums.map((r) => [r.artistId, r]));
    const bytesOf = new Map(sizes.map((r) => [r.artistId, r.bytes]));
    const artists = this.db.select().from(musicArtists).all();
    return {
      artists: artists.map((row): LibraryArtist => ({
        id: row.id,
        mbid: row.mbid,
        name: row.name,
        sortName: row.sortName,
        monitored: row.monitored,
        addedAt: row.addedAt.toISOString(),
        albumCount: albumsOf.get(row.id)?.albums ?? 0,
        // Nothing is looked for while the artist is not monitored.
        missingAlbums: row.monitored ? (albumsOf.get(row.id)?.missing ?? 0) : 0,
        sizeOnDisk: bytesOf.get(row.id) ?? 0,
        genres: JSON.parse(row.genres) as string[],
        imageUrl: artistImageUrl(row),
      })),
      sync: this.sync(artists.length > 0),
    };
  }

  /** Just who is in the library, without the counts. */
  names(): { mbid: string; name: string }[] {
    return this.db.select({ mbid: musicArtists.mbid, name: musicArtists.name }).from(musicArtists).all();
  }

  artist(id: number): MusicArtist | undefined {
    return this.db.select().from(musicArtists).where(eq(musicArtists.id, id)).get();
  }

  byMbid(mbid: string): MusicArtist | undefined {
    return this.db.select().from(musicArtists).where(eq(musicArtists.mbid, mbid)).get();
  }

  albums(artistId: number): LibraryAlbum[] {
    return this.counted(eq(musicAlbums.artistId, artistId));
  }

  album(releaseGroupMbid: string): LibraryAlbum | undefined {
    return this.counted(eq(musicAlbums.mbid, releaseGroupMbid))[0];
  }

  /** Where each of these release groups stands. Ones not in the library are left out. */
  statuses(releaseGroupMbids: string[]): Map<string, ReleaseStatus> {
    const wanted = [...new Set(releaseGroupMbids)];
    const found = new Map<string, ReleaseStatus>();
    for (let i = 0; i < wanted.length; i += 500) {
      for (const album of this.counted(inArray(musicAlbums.mbid, wanted.slice(i, i + 500)))) found.set(album.mbid, albumStatus(album));
    }
    return found;
  }

  private counted(where: SQL): LibraryAlbum[] {
    const rows = this.db
      .select({
        album: musicAlbums,
        total: sql<number>`(SELECT COUNT(*) FROM music_tracks t WHERE t.album_id = "music_albums"."id")`,
        linked: sql<number>`(SELECT COUNT(t.file_id) FROM music_tracks t WHERE t.album_id = "music_albums"."id")`,
        files: sql<number>`(SELECT COUNT(*) FROM music_files f WHERE f.album_id = "music_albums"."id")`,
      })
      .from(musicAlbums)
      .where(where)
      .all();
    return rows.map(({ album, total, linked, files }) => ({ ...album, total, files: total ? linked : files }));
  }

  private sync(hasArtists: boolean): LibrarySync {
    const scan = this.scan();
    const lastSyncedAt = scan?.finishedAt ?? null;
    if (scan?.state === 'running') return { state: 'syncing', lastSyncedAt, error: null };
    if (scan?.state === 'failed') return { state: 'error', lastSyncedAt, error: scan.error ?? 'The last scan of your music folders failed.' };
    return { state: scan?.state === 'done' || hasArtists ? 'ok' : 'never', lastSyncedAt, error: null };
  }
}

/** The type an album is shown as. */
export const albumType = (album: MusicAlbum) => releaseType(album.type, JSON.parse(album.secondaryTypes) as string[]);

/** Changes whenever the photo does, so the proxy URL can be cached forever. */
export function imageVersion(artist: Pick<MusicArtist, 'imageUrl'>): string | null {
  return artist.imageUrl ? createHash('sha256').update(artist.imageUrl).digest('hex').slice(0, 16) : null;
}

/** The image proxy's address for a library artist's photo, or null when there is none. */
export function artistImageUrl(artist: Pick<MusicArtist, 'id' | 'imageUrl'>): string | null {
  const version = imageVersion(artist);
  return version ? `api/v1/images/artist/${artist.id}?v=${version}` : null;
}
