import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists } from '../db/schema.js';
import { normalizeName } from '../discovery/engine.js';
import { SourceCache } from '../discovery/source-cache.js';
import type { DeezerClient } from '../integrations/deezer/client.js';
import { titleKey } from '../previews/previews.js';

const FRESH_FOR_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NAMES = 10_000;

/**
 * Album covers from Deezer, for when the Cover Art Archive has none or takes too long, which it
 * often does. Deezer does not know MusicBrainz ids, so the artist and the title have to be the same.
 */
export class OtherCovers {
  private readonly cache: SourceCache;
  /** What albums on pages people opened are called; those in the library are in the database. */
  private readonly names = new Map<string, { artist: string; title: string }>();

  constructor(
    private readonly db: Db,
    private readonly deezer: Pick<DeezerClient, 'searchAlbums'>,
    log: FastifyBaseLogger,
  ) {
    this.cache = new SourceCache(db, log);
  }

  /** Takes note of the albums anywhere in a response. */
  learn(value: unknown): void {
    if (Array.isArray(value)) for (const item of value) this.learn(item);
    else if (value && typeof value === 'object') {
      const { mbid, title, artistName } = value as Record<string, unknown>;
      if (typeof mbid === 'string' && typeof title === 'string' && typeof artistName === 'string') {
        this.names.delete(mbid);
        this.names.set(mbid, { artist: artistName, title });
        if (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value!);
      }
      for (const item of Object.values(value)) if (item && typeof item === 'object') this.learn(item);
    }
  }

  /** The address of a cover, or null. Rejects when Deezer cannot be asked. */
  async find(mbid: string): Promise<string | null> {
    const album = this.names.get(mbid) ?? this.inLibrary(mbid);
    if (!album) return null;
    return this.cache.get(`dz:cover:${mbid}`, FRESH_FOR_MS, async () => {
      const [artist, title] = [normalizeName(album.artist), key(album.title)];
      if (!artist || !title) return null;
      const found = (await this.deezer.searchAlbums(album.artist, album.title)).filter((a) => normalizeName(a.artist?.name ?? '') === artist && key(a.title) === title);
      // The plain edition before a deluxe or live one.
      found.sort((a, b) => a.title.length - b.title.length);
      return found.map((a) => a.cover_medium ?? a.cover_big).find(Boolean) ?? null;
    });
  }

  private inLibrary(mbid: string): { artist: string; title: string } | null {
    return this.db.select({ artist: musicArtists.name, title: musicAlbums.title }).from(musicAlbums).innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id)).where(eq(musicAlbums.mbid, mbid)).get() ?? null;
  }
}

/** MusicBrainz writes "EP" in a title only when it is on the cover, and Deezer often adds it. */
const key = (title: string) => titleKey(title).replace(/ ep$/, '');
