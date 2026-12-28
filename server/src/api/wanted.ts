import type { SearchBacklog, WantedResponse } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { NOT_CONNECTED } from '../music/acquisition.js';
import { HttpError, parse } from './errors.js';

const kind = z.enum(['missing', 'upgrade']);
const words = z.string().trim().max(100);
const listQuery = z.object({
  kind: kind.default('missing'),
  q: words.default(''),
  sort: z.enum(['released', 'artist', 'searched']).default('released'),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const mbids = z.array(z.string().regex(MBID, 'not a MusicBrainz id').transform((m) => m.toLowerCase())).min(1, 'choose at least one album').max(500, 'choose at most 500 albums');
const searchBody = z.union([z.object({ mbids }), z.object({ kind, q: words.default('') })]);
const unmonitorBody = z.object({ mbids });

/** Wanted: what is missing or could be better, and having it searched at a pace indexers allow. */
export const wantedRoutes: FastifyPluginAsync = async (app) => {
  app.get('/wanted', async (request): Promise<WantedResponse> => app.wanted.read(parse(listQuery, request.query)));

  app.post('/wanted/search', { config: { permission: 'add-albums' } }, async (request, reply) => {
    const body = parse(searchBody, request.body);
    if (!app.acquisition.ready()) throw new HttpError(409, NOT_CONNECTED);
    const backlog: SearchBacklog = app.wanted.search(body);
    void app.activity.expectMovement();
    return reply.code(202).send(backlog);
  });

  app.delete('/wanted/search', { config: { permission: 'add-albums' } }, async (): Promise<SearchBacklog> => {
    app.acquisition.forgetWaiting();
    return app.acquisition.backlog();
  });

  app.post('/wanted/unmonitor', { config: { permission: 'change-monitoring' } }, async (request, reply) => {
    app.wanted.unmonitor(parse(unmonitorBody, request.body).mbids);
    return reply.code(204).send();
  });
};
