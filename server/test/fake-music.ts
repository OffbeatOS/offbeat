import type { ReleaseQuality } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks } from '../src/db/schema.js';
import type { ImportResult, Metadata, MusicFileStore } from '../src/music/contracts.js';
import { WORLD } from './fake-catalog.js';

type Seed = Partial<typeof musicAlbums.$inferInsert> & {
  artistMonitored?: boolean;
  /** Tracks on the album, and how many of them have a file. */
  tracks?: number;
  files?: number;
  quality?: ReleaseQuality;
  filesAddedAt?: Date;
};

/** Puts an album of the fake world in the library, or any other when given an mbid and title. Answers with its row. */
export function seedAlbum(db: Db, albumMbid: string, seed: Seed = {}) {
  const { artistMonitored = true, tracks = 0, files = 0, quality = 'lossless', filesAddedAt, ...over } = seed;
  const artist = WORLD.find((a) => a.albums.some((al) => al.mbid === albumMbid)) ?? { mbid: 'artist-of-others', name: 'Other', albums: [] };
  const known = artist.albums.find((al) => al.mbid === albumMbid);
  db.insert(musicArtists).values({ mbid: artist.mbid, name: artist.name, sortName: artist.name, monitored: artistMonitored }).onConflictDoNothing().run();
  const { id: artistId } = db.select().from(musicArtists).where(eq(musicArtists.mbid, artist.mbid)).get()!;
  const album = db
    .insert(musicAlbums)
    .values({ artistId, mbid: albumMbid, title: known?.title ?? 'Album', releaseDate: known?.date ?? '2001-01-01', monitored: true, ...over })
    .returning()
    .get();
  for (let i = 1; i <= tracks; i++) {
    const file =
      i <= files
        ? db
            .insert(musicFiles)
            .values({ artistId, albumId: album.id, path: `/music/${albumMbid}/${i}`, size: 1, modifiedAt: 1, quality, ...(filesAddedAt ? { addedAt: filesAddedAt } : {}) })
            .returning()
            .get()
        : null;
    db.insert(musicTracks).values({ albumId: album.id, title: `Track ${i}`, position: i, number: String(i), fileId: file?.id ?? null }).run();
  }
  return album;
}

/** Stand-ins for Metadata and the file store: albums come from the fake world, imports answer from `results`. */
export function fakeMusic(db: () => Db) {
  const state = {
    imports: [] as Parameters<MusicFileStore['importDownload']>[0][],
    /** Answers for the next imports; after that, everything is imported. An Error is thrown. */
    results: [] as (ImportResult | Error)[],
    ensured: [] as string[],
    /** Thrown by album lookups while set. */
    metadataError: null as Error | null,
  };
  const metadata: Pick<Metadata, 'ensureAlbum'> = {
    async ensureAlbum(mbid) {
      state.ensured.push(mbid);
      if (state.metadataError) throw state.metadataError;
      const album =
        db().select().from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get() ?? seedAlbum(db(), mbid, { monitored: false, artistMonitored: false });
      return { album, tracks: [] };
    },
  };
  const files: Pick<MusicFileStore, 'importDownload'> = {
    async importDownload(input) {
      state.imports.push(input);
      const result = state.results.shift() ?? { status: 'imported', files: 3, upgraded: false };
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { state, music: { metadata, files } };
}
