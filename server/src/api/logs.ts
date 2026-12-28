import type { LogsResponse } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { parse } from './errors.js';

const query = z.object({ level: z.enum(['debug', 'info', 'warn', 'error']).default('debug'), q: z.string().trim().max(200).default('') });
const admin = { config: { role: 'admin' as const } };

/** Settings, Logs. They name folders, addresses, and people, so only admins read them. */
export const logRoutes: FastifyPluginAsync = async (app) => {
  app.get('/logs', admin, async (request): Promise<LogsResponse> => {
    const { level, q } = parse(query, request.query);
    return { entries: app.logs.list({ level, text: q }), level: app.logLevelName };
  });

  app.get('/logs/file', admin, async (_request, reply) =>
    reply
      .type('text/plain; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="offbeat.log"')
      .header('Cache-Control', 'no-store')
      .send(app.logs.text()),
  );
};
