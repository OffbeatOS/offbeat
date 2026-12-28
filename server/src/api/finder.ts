import type { AlbumReleases, ProwlarrSaved, ProwlarrSettingsView } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { DownloadClientError } from '../downloads/client.js';
import { IndexerError } from '../indexers/source.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { ProwlarrClient } from '../integrations/prowlarr/client.js';
import { clearProwlarr, loadProwlarr, saveProwlarr, toProwlarrView } from '../integrations/prowlarr/settings.js';
import { PROWLARR } from '../integrations/prowlarr/source.js';
import { mbidParams } from './catalog.js';
import { HttpError, parse } from './errors.js';

const prowlarrBody = z.object({
  url: z.string().trim().min(1, 'enter the address').max(500),
  apiKey: z.string().trim().min(1).max(200).optional(),
});

const downloadBody = z.object({ releaseId: z.string().regex(/^[A-Za-z0-9_-]{22}$/, 'not a release id') });

/**
 * The Prowlarr connection, what the indexers offer for an album, and
 * downloading it. Admins only: results name the indexers.
 */
export const finderRoutes: FastifyPluginAsync<{ timeoutMs?: number }> = async (app, { timeoutMs }) => {
  const admin = { config: { role: 'admin' as const } };

  app.get('/settings/prowlarr', admin, async (): Promise<ProwlarrSettingsView> => toProwlarrView(loadProwlarr(app.settings)));

  app.put('/settings/prowlarr', admin, async (request): Promise<ProwlarrSaved> => {
    const body = parse(prowlarrBody, request.body);
    return upstream(async () => {
      const saved = loadProwlarr(app.settings);
      const { baseUrl } = new ProwlarrClient({ url: body.url, apiKey: '' });
      // The saved key only ever goes to the address it was saved for.
      const apiKey = body.apiKey ?? (saved?.url === baseUrl ? saved.apiKey : undefined);
      if (!apiKey) throw new HttpError(422, 'Enter the API key for this address');
      const indexers = await new ProwlarrClient({ url: baseUrl, apiKey, timeoutMs }).check();
      const next = { url: baseUrl, apiKey };
      saveProwlarr(app.settings, next);
      app.indexers.state.resume(PROWLARR);
      request.log.info('Prowlarr connected');
      return { settings: toProwlarrView(next), indexers };
    });
  });

  app.delete('/settings/prowlarr', admin, async (request): Promise<ProwlarrSettingsView> => {
    clearProwlarr(app.settings);
    app.indexers.state.forget(PROWLARR);
    request.log.info('Prowlarr disconnected');
    return toProwlarrView(null);
  });

  app.get('/albums/:mbid/releases', admin, async (request): Promise<AlbumReleases> => {
    const { mbid } = parse(mbidParams, request.params);
    return upstream(() => app.finder.releases(mbid.toLowerCase()));
  });

  app.post('/albums/:mbid/download', admin, async (request, reply) => {
    const { mbid } = parse(mbidParams, request.params);
    const { releaseId } = parse(downloadBody, request.body);
    await upstream(() => app.downloads.start(mbid.toLowerCase(), releaseId, request.user ?? null));
    // It shows up in Activity, for everyone watching.
    void app.activity.expectMovement();
    return reply.code(202).send({ queued: true });
  });
};

/** Upstream trouble as readable errors, never 401, so it cannot look like an expired session. */
async function upstream<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof IndexerError || error instanceof DownloadClientError) throw new HttpError(422, error.message);
    if (error instanceof MusicBrainzNotFound) throw new HttpError(404, error.message);
    if (error instanceof MusicBrainzError) throw new HttpError(503, error.message);
    throw error;
  }
}
