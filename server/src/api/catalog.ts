import type { AlbumDetail, ArtistDetail, ReleaseStatus, SearchResponse, UpdatedArtists } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { HttpError, parse } from './errors.js';

/** Album cover URLs as `ImageUrls.releaseGroupCover` writes them. */
const COVER_URL = /api\/v1\/images\/album\/([0-9a-f-]{36})/g;
export const mbidParams = z.object({ mbid: z.string().regex(MBID, 'not a MusicBrainz id') });
/** `quick=true` answers with what is known first. A page asks for both at once. */
const quickQuery = z.object({ quick: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
const searchQuery = quickQuery.extend({ q: z.string().trim().min(2, 'type at least 2 characters').max(100) });
const addAlbumBody = z.object({
  artistMbid: z.string().regex(MBID, 'not a MusicBrainz id'),
  // Confirms monitoring an unmonitored artist again even though other albums would resume.
  resumeMonitoring: z.boolean().default(false),
});
const updateAlbumBody = z.object({ monitored: z.boolean() });
const profileId = z.number().int().positive().nullable().optional();
const updateArtistBody = z.object({ monitored: z.boolean().optional(), profileId });
const updateArtistsBody = z.object({
  mbids: z.array(z.string().regex(MBID, 'not a MusicBrainz id').transform((m) => m.toLowerCase())).min(1, 'choose at least one artist').max(20_000),
  monitor: z.enum(['all', 'latest', 'future', 'none']).optional(),
  profileId,
});

/**
 * Search, artist, and album pages, plus one-click adds. Upstream problems come
 * back as readable 404 or 503 errors, never 401, so they cannot look like an
 * expired session.
 */
export const catalogRoutes: FastifyPluginAsync = async (app) => {
  const upstream = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof MusicBrainzNotFound) throw new HttpError(404, error.message);
      if (error instanceof MusicBrainzError) throw new HttpError(503, error.message);
      throw error;
    }
  };

  /** Starts fetching the album covers in a response the browser is about to render. */
  function warmCovers<T>(response: T): T {
    app.otherCovers.learn(response);
    app.artwork.warmAlbums([...JSON.stringify(response).matchAll(COVER_URL)].map((m) => m[1]!));
    return response;
  }

  app.get('/search', async (request, reply): Promise<SearchResponse> => {
    const { q, quick } = parse(searchQuery, request.query);
    // Somebody who types on has no use for what they typed first, and MusicBrainz answers one question a second.
    const gone = new AbortController();
    reply.raw.once('close', () => gone.abort());
    if (quick) return upstream(() => app.catalog.quickSearch(q, gone.signal));
    return warmCovers(await upstream(() => app.catalog.search(q, gone.signal)));
  });

  app.get('/artists/:mbid', async (request): Promise<ArtistDetail> => {
    const { mbid } = parse(mbidParams, request.params);
    if (parse(quickQuery, request.query).quick) return upstream(() => app.catalog.quickArtist(mbid.toLowerCase()));
    return warmCovers(await upstream(() => app.catalog.artist(mbid.toLowerCase())));
  });

  app.post('/artists/:mbid', { config: { permission: 'add-artists' } }, async (request): Promise<ArtistDetail> => {
    const { mbid } = parse(mbidParams, request.params);
    return upstream(() => app.catalog.addArtist(mbid.toLowerCase(), request.user?.id ?? null));
  });

  app.patch('/artists/:mbid', { config: { permission: 'change-monitoring' } }, async (request): Promise<ArtistDetail> => {
    const { mbid } = parse(mbidParams, request.params);
    const change = parse(updateArtistBody, request.body);
    return upstream(() => app.catalog.updateArtist(mbid.toLowerCase(), change));
  });

  app.patch('/artists', { config: { permission: 'change-monitoring' } }, async (request): Promise<UpdatedArtists> => {
    const { mbids, ...change } = parse(updateArtistsBody, request.body);
    return { updated: app.catalog.updateArtists(mbids, change) };
  });

  app.get('/albums/:mbid', async (request): Promise<AlbumDetail> => {
    const { mbid } = parse(mbidParams, request.params);
    return warmCovers(await upstream(() => app.catalog.album(mbid.toLowerCase())));
  });

  app.patch('/albums/:mbid', { config: { permission: 'change-monitoring' } }, async (request): Promise<AlbumDetail> => {
    const { mbid } = parse(mbidParams, request.params);
    const { monitored } = parse(updateAlbumBody, request.body);
    return upstream(() => app.catalog.setAlbumMonitored(mbid.toLowerCase(), monitored));
  });

  app.post('/albums/:mbid/search', { config: { permission: 'add-albums' } }, async (request, reply) => {
    const { mbid } = parse(mbidParams, request.params);
    app.catalog.searchAlbum(mbid.toLowerCase());
    void app.activity.expectMovement();
    return reply.code(202).send({ queued: true });
  });

  /**
   * Starts adding an album and answers at once, unless the artist is
   * unmonitored with other albums still monitored: monitoring it again would
   * resume those too, so that needs `resumeMonitoring` (409 first). An album
   * add can take a while (a new artist's albums come from MusicBrainz, a
   * request a second). The result arrives as an add-result event on /events
   * and shows in Activity.
   */
  app.post('/albums/:mbid', { config: { permission: 'add-albums' } }, async (request, reply) => {
    const { mbid } = parse(mbidParams, request.params);
    const { artistMbid, resumeMonitoring } = parse(addAlbumBody, request.body);
    if (!resumeMonitoring) {
      const resumed = app.catalog.albumsResumedBy(mbid.toLowerCase(), artistMbid.toLowerCase());
      if (resumed.length) throw new HttpError(409, resumesMessage(resumed));
    }
    await upstream(() => app.activity.startAlbumAdd(mbid.toLowerCase(), artistMbid.toLowerCase(), request.user?.id ?? null));
    const status: ReleaseStatus = { kind: 'adding' };
    return reply.code(202).send({ status });
  });
};

/** Explains which albums monitoring the artist again would resume (at most three named). */
export function resumesMessage(titles: string[]): string {
  const shown = titles.slice(0, 3);
  const more = titles.length - shown.length;
  const list = more ? `${shown.join(', ')} and ${more} more` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
  const count = titles.length === 1 ? '1 other album' : `${titles.length} other albums`;
  return `This will also resume monitoring ${count} by this artist: ${list}.`;
}
