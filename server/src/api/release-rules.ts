import type { ReleaseRulesView } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { loadReleaseOptions, releaseOptionsChangeSchema, saveReleaseOptions } from '../finder/options.js';
import { loadIndexers } from '../indexers/settings.js';
import { parse } from './errors.js';

/** How Offbeat chooses among releases by itself. Admins only: rules can name indexers. */
export const releaseRuleRoutes: FastifyPluginAsync = async (app) => {
  const admin = { config: { role: 'admin' as const } };
  const view = (): ReleaseRulesView => ({
    ...loadReleaseOptions(app.settings),
    downloadable: app.finder.downloadable(),
    indexers: loadIndexers(app.settings).map((indexer) => indexer.name),
  });

  app.get('/settings/release-rules', admin, async (): Promise<ReleaseRulesView> => view());

  app.put('/settings/release-rules', admin, async (request): Promise<ReleaseRulesView> => {
    const change = parse(releaseOptionsChangeSchema, request.body);
    saveReleaseOptions(app.settings, { ...loadReleaseOptions(app.settings), ...change });
    request.log.info('Release rules changed');
    return view();
  });
};
