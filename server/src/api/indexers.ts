import type { IndexerTestResult, IndexersView } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { indexerClient } from '../indexers/indexers.js';
import { type StoredIndexer, loadIndexers, newIndexerId, saveIndexers, sourceKey, toIndexerView } from '../indexers/settings.js';
import { IndexerError, IndexerLimited } from '../indexers/source.js';
import { normalizeNewznabUrl } from '../integrations/newznab/client.js';
import { HttpError, parse } from './errors.js';

const MAX_INDEXERS = 50;

const JACKETT_EXAMPLE = 'http://jackett:9117/api/v2.0/indexers/name/results/torznab';

const indexerBody = z.object({
  kind: z.enum(['newznab', 'torznab']).optional(),
  name: z.string().trim().min(1, 'enter a name').max(60),
  url: z.string().trim().min(1, 'enter the address').max(500),
  apiKey: z.string().trim().min(1).max(200).optional(),
  categories: z.array(z.number().int().min(1).max(999_999)).min(1, 'enter at least one category').max(30),
  enabled: z.boolean(),
  priority: z.number().int().min(1).max(50),
});
const testBody = indexerBody.extend({ id: z.string().max(40).optional() });
const idParams = z.object({ id: z.string().max(40) });

/** The indexers added in Offbeat itself. Admins only. */
export const indexerRoutes: FastifyPluginAsync<{ timeoutMs?: number }> = async (app, { timeoutMs }) => {
  const admin = { config: { role: 'admin' as const } };

  const view = (): IndexersView => {
    const { checkedAt, error } = app.newPosts.status();
    return {
      indexers: loadIndexers(app.settings)
        .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
        .map((i) => {
          const key = sourceKey(i.id);
          return toIndexerView(i, app.indexers.state.paused(key, 'search') ?? app.indexers.state.paused(key, 'download'));
        }),
      newPosts: { checkedAt: checkedAt?.toISOString() ?? null, error },
    };
  };

  const find = (id: string): StoredIndexer => {
    const found = loadIndexers(app.settings).find((i) => i.id === id);
    if (!found) throw new HttpError(404, 'That indexer is no longer there');
    return found;
  };

  /** What to store, with the saved key when none was typed. That key only ever goes to the address it was saved for. */
  const merged = (body: z.infer<typeof indexerBody>, saved?: StoredIndexer): Omit<StoredIndexer, 'id'> => {
    const kind = saved?.kind ?? body.kind ?? 'newznab';
    const url = kind === 'torznab' ? normalizeNewznabUrl(body.url, JACKETT_EXAMPLE) : normalizeNewznabUrl(body.url);
    const apiKey = body.apiKey ?? (saved?.url === url ? saved.apiKey : undefined);
    if (!apiKey && kind === 'newznab') throw new HttpError(422, 'Enter the API key for this address');
    const { name, enabled, priority } = body;
    return { kind, name, url, apiKey: apiKey ?? '', categories: [...new Set(body.categories)], enabled, priority };
  };

  const clientFor = (indexer: Omit<StoredIndexer, 'id'>) => indexerClient(indexer, timeoutMs);
  const check = (indexer: Omit<StoredIndexer, 'id'>) => app.indexers.paced('check', () => clientFor(indexer).check());

  /** A used up limit still proves that the address and key are right. */
  const checkForSaving = async (indexer: Omit<StoredIndexer, 'id'>) => {
    try {
      await check(indexer);
    } catch (error) {
      if (!(error instanceof IndexerLimited)) throw error;
    }
  };

  const refuseSameName = (name: string, id?: string) => {
    if (loadIndexers(app.settings).some((i) => i.id !== id && i.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, `There already is an indexer called ${name}`);
    }
  };

  app.get('/settings/indexers', admin, async (): Promise<IndexersView> => view());

  app.post('/settings/indexers/test', admin, async (request): Promise<IndexerTestResult> => {
    const { id, ...body } = parse(testBody, request.body);
    return upstream(async () => {
      const indexer = merged(body, id ? find(id) : undefined);
      const posts = await check(indexer);
      // Only a help for choosing: not every indexer answers this.
      const categories = await app.indexers.paced('check', () => clientFor(indexer).musicCategories()).catch(() => []);
      return { hasPosts: posts > 0, categories };
    });
  });

  app.post('/settings/indexers', admin, async (request, reply): Promise<IndexersView> => {
    const body = parse(indexerBody, request.body);
    return upstream(async () => {
      refuseSameName(body.name);
      if (loadIndexers(app.settings).length >= MAX_INDEXERS) throw new HttpError(422, `Offbeat takes up to ${MAX_INDEXERS} indexers`);
      const indexer = merged(body);
      await checkForSaving(indexer);
      refuseSameName(body.name); // it could have been added twice in the time that took
      saveIndexers(app.settings, [...loadIndexers(app.settings), { id: newIndexerId(), ...indexer }]);
      request.log.info({ name: indexer.name }, 'Indexer added');
      reply.code(201);
      return view();
    });
  });

  app.put('/settings/indexers/:id', admin, async (request): Promise<IndexersView> => {
    const { id } = parse(idParams, request.params);
    const body = parse(indexerBody, request.body);
    return upstream(async () => {
      const saved = find(id);
      refuseSameName(body.name, id);
      const next = merged(body, saved);
      const reachedDifferently = next.url !== saved.url || next.apiKey !== saved.apiKey || next.categories.join() !== saved.categories.join();
      // Turning one off, or renaming it, must work while it is down.
      if (next.enabled && (reachedDifferently || !saved.enabled)) await checkForSaving(next);
      find(id); // it could have been removed in the time that took
      saveIndexers(app.settings, loadIndexers(app.settings).map((i) => (i.id === id ? { id, ...next } : i)));
      if (reachedDifferently) app.indexers.state.resume(sourceKey(id));
      request.log.info({ name: next.name, enabled: next.enabled }, 'Indexer changed');
      return view();
    });
  });

  app.delete('/settings/indexers/:id', admin, async (request): Promise<IndexersView> => {
    const { id } = parse(idParams, request.params);
    const { name } = find(id);
    saveIndexers(app.settings, loadIndexers(app.settings).filter((i) => i.id !== id));
    app.indexers.state.forget(sourceKey(id));
    request.log.info({ name }, 'Indexer removed');
    return view();
  });
};

/** Never 401, so it cannot look like an expired session. */
async function upstream<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof IndexerError) throw new HttpError(422, error.message);
    throw error;
  }
}
