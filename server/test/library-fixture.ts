import type { Db } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks } from '../src/db/schema.js';
import type { MusicAlbum, MusicArtist, MusicFile, MusicTrack } from '../src/music/contracts.js';
import { type CatalogArtist, WORLD, editionsOf } from './fake-catalog.js';

export interface SeedOptions {
  monitored?: boolean;
  monitorNew?: boolean;
  /** Release group ids to monitor, or all of them. Default none. */
  monitorAlbums?: 'all' | string[];
  /** Release group ids whose tracks all have a file, or all of them. Default none. */
  files?: 'all' | string[];
  /** Load track lists. Default true. */
  tracks?: boolean;
  /** Where the files are said to be; nothing is written to disk. */
  root?: string;
}

export interface SeededAlbum {
  album: MusicAlbum;
  tracks: MusicTrack[];
  files: MusicFile[];
}

/**
 * Puts one of WORLD's artists in the library, with its albums and tracks, as
 * though Metadata had added it. Files are rows only, unless `root` has them.
 */
export function addToLibrary(db: Db, artist: CatalogArtist = WORLD[0]!, options: SeedOptions = {}): { artist: MusicArtist; albums: SeededAlbum[] } {
  const { monitored = true, monitorNew = true, monitorAlbums = [], files = [], tracks: withTracks = true, root = '/music' } = options;
  const includes = (list: 'all' | string[], mbid: string) => list === 'all' || list.includes(mbid);
  const row = db
    .insert(musicArtists)
    .values({
      mbid: artist.mbid,
      name: artist.name,
      sortName: artist.sortName ?? artist.name,
      genres: JSON.stringify(artist.genres ?? []),
      monitored,
      monitorNew,
      path: `${root}/${artist.name}`,
      refreshedAt: new Date(),
    })
    .returning()
    .get();
  const albums = artist.albums.map((al): SeededAlbum => {
    const album = db
      .insert(musicAlbums)
      .values({
        artistId: row.id,
        mbid: al.mbid,
        title: al.title,
        type: al.type,
        secondaryTypes: JSON.stringify(al.secondaryTypes ?? []),
        releaseDate: al.date,
        releaseMbid: withTracks ? editionsOf(al)[0]!.mbid : null,
        monitored: includes(monitorAlbums, al.mbid),
      })
      .returning()
      .get();
    const seeded: SeededAlbum = { album, tracks: [], files: [] };
    for (const [i, t] of withTracks ? al.tracks.entries() : []) {
      let fileId: number | null = null;
      if (includes(files, al.mbid)) {
        const name = `${String(i + 1).padStart(2, '0')} - ${t.title}.flac`;
        const file = db
          .insert(musicFiles)
          .values({
            artistId: row.id,
            albumId: album.id,
            path: `${root}/${artist.name}/${al.title}/${name}`,
            size: 20_000_000,
            modifiedAt: 1_700_000_000_000,
            quality: 'lossless',
            codec: 'FLAC',
          })
          .returning()
          .get();
        seeded.files.push(file);
        fileId = file.id;
      }
      seeded.tracks.push(
        db
          .insert(musicTracks)
          .values({ albumId: album.id, recordingMbid: t.recordingMbid, title: t.title, position: i + 1, number: String(i + 1), durationMs: t.durationMs, fileId })
          .returning()
          .get(),
      );
    }
    return seeded;
  });
  return { artist: row, albums };
}
