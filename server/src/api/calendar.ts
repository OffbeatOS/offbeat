import type { CalendarFeed, CalendarResponse } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { HttpError } from './errors.js';

const pathOf = (token: string | null): CalendarFeed => ({ path: token && `api/v1/calendar/feed/${token}.ics` });

/** Upcoming and recent releases, and the same as a feed that calendar apps can follow. */
export const calendarRoutes: FastifyPluginAsync = async (app) => {
  app.get('/calendar', async (): Promise<CalendarResponse> => app.calendar.read());

  app.get('/calendar/feed', async (request): Promise<CalendarFeed> => pathOf(app.calendar.token(request.user!.id)));

  app.post('/calendar/feed', async (request): Promise<CalendarFeed> => pathOf(app.calendar.renew(request.user!.id)));

  app.delete('/calendar/feed', async (request): Promise<CalendarFeed> => {
    app.calendar.forget(request.user!.id);
    return pathOf(null);
  });

  // Calendar apps cannot sign in: the secret in the address is the key. The log would keep it, so nothing is logged.
  app.get<{ Params: { token: string } }>('/calendar/feed/:token', { config: { public: true }, logLevel: 'silent' }, async (request, reply) => {
    if (!app.calendar.allows(request.params.token.replace(/\.ics$/, ''))) throw new HttpError(404, 'This calendar address does not work anymore.');
    return reply
      .header('Cache-Control', 'private, no-cache')
      .type('text/calendar; charset=utf-8')
      .send(app.calendar.ics(app.notifier.load().publicUrl));
  });
};
