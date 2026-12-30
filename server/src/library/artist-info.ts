import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { normalizeName } from '../discovery/engine.js';
import { SourceCache } from '../discovery/source-cache.js';
import type { DeezerArtist, DeezerClient } from '../integrations/deezer/client.js';
import { DeezerMemory } from '../integrations/deezer/memory.js';
import type { WikipediaArticle, WikipediaClient } from '../integrations/wikipedia/client.js';
import { titleKey } from '../previews/previews.js';

const DAY = 24 * 60 * 60 * 1000;
const FRESH_FOR_MS = 30 * DAY;
/** Same-name artists whose albums are compared, at most. */
const CANDIDATES = 4;

export interface ArtistPhoto {
  imageUrl: string;
  /** A larger copy, for wide places. */
  bannerUrl: string | null;
}

/**
 * Photos and biographies for artists, which MusicBrainz does not have. Both
 * are extras: any failure is logged and answers null, never an error.
 */
export class ArtistInfo {
  private readonly cache: SourceCache;
  private readonly photos = new DeezerMemory();

  constructor(
    db: Db,
    private readonly deezer: DeezerClient,
    private readonly wikipedia: WikipediaClient,
    private readonly log: FastifyBaseLogger,
  ) {
    this.cache = new SourceCache(db, log);
  }

  /**
   * The artist's photo on Deezer: exactly this name, and with several artists
   * of that name, the one who made one of `albums`, or else the best known.
   */
  async photo(mbid: string, name: string, albums: string[] = []): Promise<ArtistPhoto | null> {
    // Answers found without albums to compare can be the wrong namesake, so they are kept apart.
    const key = albums.length ? `photo:${mbid}` : `photo-by-name:${mbid}`;
    try {
      const confirmed = albums.length ? undefined : this.photos.peek<ArtistPhoto | null>(`photo:${mbid}`, FRESH_FOR_MS);
      return confirmed ?? (await this.photos.get(key, FRESH_FOR_MS, () => this.findPhoto(name, albums)));
    } catch (error) {
      this.log.debug({ err: error, mbid }, 'No artist photo');
      return null;
    }
  }

  /** The introduction of the artist's Wikipedia article, from their MusicBrainz links. */
  async biography(mbid: string, links: { type: string; url: string }[]): Promise<WikipediaArticle | null> {
    try {
      return await this.cache.get(`wp:article:${mbid}`, FRESH_FOR_MS, () => this.wikipedia.biography(links));
    } catch (error) {
      this.log.debug({ err: error, mbid }, 'No artist biography');
      return null;
    }
  }

  /** Where the biography that is stored for this artist came from, as far as that is known. Asks nobody. */
  biographyUrl(mbid: string): string | null {
    return this.cache.peek<WikipediaArticle | null>(`wp:article:${mbid}`, Infinity)?.url ?? null;
  }

  private async findPhoto(name: string, albums: string[]): Promise<ArtistPhoto | null> {
    const wanted = normalizeName(name);
    const named = (await this.deezer.searchArtists(name)).filter((a) => normalizeName(a.name) === wanted);
    named.sort((a, b) => (b.nb_fan ?? 0) - (a.nb_fan ?? 0));
    let chosen = named[0];
    if (named.length > 1 && albums.length) {
      const known = new Set(albums.map(titleKey).filter(Boolean));
      for (const candidate of named.slice(0, CANDIDATES)) {
        const titles = await this.deezer.albums(candidate.id);
        if (!titles.some((album) => known.has(titleKey(album.title)))) continue;
        chosen = candidate;
        break;
      }
    }
    return chosen ? photoOf(chosen) : null;
  }
}

/** Resolves with what `work` gives, or with null after `ms`. The work goes on, so its answer is cached for next time. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function photoOf(artist: DeezerArtist): ArtistPhoto | null {
  // An artist without a photo gets a gray silhouette, whose address has no picture id (or the hash of nothing).
  const real = (url: string | null | undefined) => (url && !/\/artist\/(\/|d41d8cd98f00b204e9800998ecf8427e)/.test(url) ? url : null);
  const imageUrl = real(artist.picture_big) ?? real(artist.picture_xl);
  return imageUrl ? { imageUrl, bannerUrl: real(artist.picture_xl) } : null;
}
