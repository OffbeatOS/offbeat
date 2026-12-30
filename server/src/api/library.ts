import type { LibraryResponse } from '@offbeat/shared';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { within } from '../library/artist-info.js';
import type { Artwork } from '../library/artwork.js';
import { imageVersion } from '../library/library.js';
import { parse } from './errors.js';

// Strict: digits only, so "1e3", "0x10", or "1.0" never reach a lookup.
const imageParams = z.object({ id: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number) });
const imageQuery = z.object({ v: z.string().max(64).optional() });
const albumImageParams = z.object({ mbid: z.string().regex(MBID).transform((m) => m.toLowerCase()) });
const remoteQuery = z.object({
  u: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/),
  s: z.string().length(22).regex(/^[A-Za-z0-9_-]+$/),
});

const IMMUTABLE = 'private, max-age=31536000, immutable';

function sendImage(reply: FastifyReply, artwork: Artwork, cacheControl: string) {
  return reply
    .type(artwork.contentType)
    // The browser may not keep what Offbeat may not.
    .header('Cache-Control', artwork.passing ? 'no-store' : cacheControl)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .send(artwork.body);
}

const COVER_WAIT_MS = 6000;

/** Any signed-in user can browse the library. */
export const libraryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/library', async (): Promise<LibraryResponse> => app.library.read());

  /** The same as GET /library, which is always up to date. Kept for clients that ask for a refresh. */
  app.post('/library/refresh', async (): Promise<LibraryResponse> => app.library.read());

  /**
   * Artist photos through Offbeat, so the browser talks to nobody else. The
   * `v` query changes with the photo, so matching URLs are immutable.
   */
  app.get('/images/artist/:id', async (request, reply) => {
    const { id } = parse(imageParams, request.params);
    const { v } = parse(imageQuery, request.query);
    const artist = app.library.artist(id);
    const artwork = artist ? await app.artwork.artist(artist) : null;
    if (!artist || !artwork) return reply.code(404).send();

    const current = v !== undefined && v === imageVersion(artist);
    return sendImage(reply, artwork, current ? IMMUTABLE : 'private, no-cache');
  });

  /** Album covers. A 404 means use the placeholder, for now or for good. */
  app.get('/images/album/:mbid', async (request, reply) => {
    const { mbid } = parse(albumImageParams, request.params);
    // A browser asks for only a few things at a time, so a slow cover must not hold up the rest. It asks again later.
    const artwork = await within(COVER_WAIT_MS, app.artwork.album(mbid));
    if (!artwork) return reply.code(404).header('Cache-Control', 'no-store').send();
    // A cover can change, so cache for a day, not forever.
    return sendImage(reply, artwork, 'private, max-age=86400');
  });

  /**
   * Public artwork (search results, non-library artists, album covers). Only
   * URLs Offbeat signed, on allowlisted hosts, are fetched.
   */
  app.get('/images/remote', async (request, reply) => {
    const { u, s } = parse(remoteQuery, request.query);
    const url = app.imageUrls.verify(u, s);
    if (!url) return reply.code(404).send();
    const artwork = await app.artwork.remote(url);
    if (!artwork) return reply.code(404).send();
    // The URL is part of the signed request, so a given proxy URL never changes content.
    return sendImage(reply, artwork, IMMUTABLE);
  });
};
