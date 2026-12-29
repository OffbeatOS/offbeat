import type { ActivityHistory, ActivitySnapshot, HistoryItem } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { NotFound } from '../activity/activity.js';
import { MusicBrainzError } from '../integrations/musicbrainz/client.js';
import { DownloadClientError } from '../downloads/client.js';
import { isSignedIn } from '../auth/sessions.js';
import { users } from '../db/schema.js';
import { HttpError, parse } from './errors.js';

const itemParams = z.object({ id: z.string().regex(/^(add|search|download):[A-Za-z0-9-]{1,64}$/, 'not an activity id') });
/** `deleteFiles`: what a blocked download downloaded goes too. Never assumed. */
const removeBody = z.object({ deleteFiles: z.boolean().default(false) });
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(30) });
const HEARTBEAT_MS = 25_000;

/**
 * Activity for every signed-in user. Browsers keep one Server-Sent Events
 * stream open instead of polling; the server polls the download clients once for everyone.
 */
export const activityRoutes: FastifyPluginAsync<{ cookieName: string }> = async (app, { cookieName }) => {
  const streams = new Set<ServerResponse>();

  // Hijacked responses are outside Fastify's control; end them on shutdown.
  app.addHook('onClose', async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });

  app.get('/activity', async (request): Promise<ActivitySnapshot> => {
    if (!app.activity.current().updatedAt) await app.activity.refresh();
    return request.user!.role === 'admin' ? app.activity.current() : forMembers(app.activity.current());
  });

  app.get('/activity/history', async (request): Promise<ActivityHistory> => {
    const { limit } = parse(historyQuery, request.query);
    const history = app.activity.history(limit);
    return request.user!.role === 'admin' ? history : { ...history, items: history.items.map(historyForMembers) };
  });

  app.get('/events', (request, reply) => {
    reply.hijack();
    const { id, role } = request.user!;
    const token = request.authVia === 'password' ? request.cookies[cookieName] : undefined;
    /** The stream stays open for hours, in which an account can be removed, changed, or signed out. */
    const isStillAllowed = () =>
      app.db.select({ role: users.role }).from(users).where(eq(users.id, id)).get()?.role === role && (!token || isSignedIn(app.db, token));
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Stop nginx and similar proxies from buffering the stream.
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    streams.add(res);

    const unsubscribe = app.activity.subscribe((event) => {
      const data = event.type === 'activity' && role !== 'admin' ? forMembers(event.data) : event.data;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      // The browser asks again, and is then told that it has to sign in.
      if (isStillAllowed()) res.write(': ping\n\n');
      else res.end();
    }, HEARTBEAT_MS);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(res);
    });
  });

  // Retry blocklists the release and searches again: asking for the album anew.
  app.post('/activity/:id/retry', { config: { permission: 'add-albums' } }, async (request, reply) => {
    const { id } = parse(itemParams, request.params);
    await guard(() => app.activity.retry(id));
    return reply.code(202).send({ queued: true });
  });

  // For a download that was blocked because it does not match well enough.
  app.post('/activity/:id/import', { config: { role: 'admin' } }, async (request, reply) => {
    const { id } = parse(itemParams, request.params);
    await guard(() => app.activity.import(id));
    return reply.code(202).send({ queued: true });
  });

  app.delete('/activity/:id', { config: { permission: 'delete' } }, async (request, reply) => {
    const { id } = parse(itemParams, request.params);
    const { deleteFiles } = parse(removeBody, request.body ?? {});
    await guard(() => app.activity.cancel(id, { deleteFiles }));
    return reply.code(202).send({ removed: true });
  });
};

/** A folder on the server, or where another service is. */
const INTERNAL = /(?:^|[\s"'(])(?:\/[^\s/]|[A-Za-z]:\\|\\\\)|:\/\/|[\w.\]-]:\d{2,5}\b/;

/** Activity without what only concerns whoever runs the server: its folders, and the addresses of other services. */
export function forMembers(snapshot: ActivitySnapshot): ActivitySnapshot {
  return {
    ...snapshot,
    error: snapshot.error && 'Offbeat is having trouble with downloads. An admin can see more here.',
    attention: snapshot.attention.map((item) => ({
      ...item,
      reason: item.reason && INTERNAL.test(item.reason) ? 'Something went wrong. An admin can see more here.' : item.reason,
      messages: item.messages.filter((text) => !INTERNAL.test(text)),
    })),
    history: snapshot.history.map(historyForMembers),
  };
}

const historyForMembers = (item: HistoryItem): HistoryItem => ({ ...item, detail: item.detail && INTERNAL.test(item.detail) ? null : item.detail });

async function guard(run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    if (error instanceof NotFound) throw new HttpError(404, 'That item is no longer in Activity');
    if (error instanceof DownloadClientError) throw new HttpError(422, error.message);
    if (error instanceof MusicBrainzError) throw new HttpError(503, error.message);
    throw error;
  }
}
