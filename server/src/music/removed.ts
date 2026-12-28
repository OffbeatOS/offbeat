import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists } from '../db/schema.js';
import { Exclusions } from '../lists/exclusions.js';
import type { SettingsStore } from '../settings/store.js';
import type { MusicAlbum, MusicArtist } from './contracts.js';

const KEY = 'library-removed';
const removedSchema = z.object({
  /** Artists removed while their files stayed, with the albums those files are. */
  artists: z.array(z.object({ mbid: z.string(), albums: z.array(z.string()) })),
  albums: z.array(z.string()),
});

/**
 * What was taken out of the library while its files stayed in the music
 * folders, so the next scan does not bring it straight back. Adding the artist,
 * or the album, again is enough to have its files count again.
 */
export class Removed {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
  ) {}

  /** Somebody removed this, with its files or without, so no import list may add it again. */
  noteForLists({ artist, album }: { artist: MusicArtist; album: MusicAlbum | null }) {
    const item = album ? { kind: 'album' as const, mbid: album.mbid, name: album.title, artistName: artist.name } : { kind: 'artist' as const, mbid: artist.mbid, name: artist.name, artistName: null };
    new Exclusions(this.settings).add({ ...item, reason: 'removed' });
  }

  addArtist(mbid: string, albums: string[]) {
    const now = this.load();
    this.save({ ...now, artists: [...now.artists.filter((a) => a.mbid !== mbid), { mbid, albums }] });
  }

  addAlbum(mbid: string) {
    const now = this.load();
    this.save({ ...now, albums: [...new Set([...now.albums, mbid])] });
  }

  /** Whether a scan should leave files of this album without one. */
  hasAlbum(mbid: string): boolean {
    const { artists, albums } = this.load();
    const album = this.db.select({ monitored: musicAlbums.monitored }).from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get();
    if (albums.includes(mbid) && album && !album.monitored) return true;
    return artists.some((artist) => artist.albums.includes(mbid) && !this.isHere(artist.mbid));
  }

  /** Whether this artist was taken out at some time. It only counts while they are not in the library. */
  wasArtist(mbid: string | undefined): boolean {
    return this.load().artists.some((artist) => artist.mbid === mbid);
  }

  private isHere(artistMbid: string): boolean {
    return !!this.db.select({ id: musicArtists.id }).from(musicArtists).where(eq(musicArtists.mbid, artistMbid)).get();
  }

  private load(): z.infer<typeof removedSchema> {
    return this.settings.get(KEY, removedSchema) ?? { artists: [], albums: [] };
  }

  private save(value: z.infer<typeof removedSchema>) {
    this.settings.set(KEY, value, { encrypted: false });
  }
}
