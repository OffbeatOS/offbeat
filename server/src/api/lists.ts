import type { ListExclusionsView, ListPreview, ListsView } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { ListProblem, checkAddress } from '../lists/address.js';
import { isReadable } from '../lists/lists.js';
import { type StoredList, type StoredSource, listRequest, sourceRequest } from '../lists/stored.js';
import { MusicBrainzError, MusicBrainzNotFound, MusicBrainzUnusable } from '../integrations/musicbrainz/client.js';
import { hasProfile } from '../music/profiles.js';
import { HttpError, parse } from './errors.js';

const MAX_LISTS = 50;

const mbid = z.string().regex(MBID, 'not a MusicBrainz id').transform((id) => id.toLowerCase());
const idParams = z.object({ id: z.string().max(40) });
const mbidParams = z.object({ mbid });
const previewBody = z.object({ id: z.string().max(40).optional(), source: sourceRequest, maxPerRun: z.number().int().min(1).max(50) });
const suggestionBody = z.object({ mbid, action: z.enum(['add', 'exclude']) });
const resolveBody = z.object({ key: z.string().min(1).max(1000), mbid: mbid.nullable() });
const exclusionBody = z.object({ kind: z.enum(['artist', 'album']), mbid, name: z.string().trim().min(1).max(500), artistName: z.string().trim().max(500).nullable() });

/** Import lists (Settings, Lists), and what they never add. Admins only. */
export const listRoutes: FastifyPluginAsync = async (app) => {
  const admin = { config: { role: 'admin' as const } };
  const { lists } = app;

  const find = (id: string): StoredList => {
    const list = lists.store.get(id);
    if (!list) throw new HttpError(404, 'That list is no longer there');
    return list;
  };

  /** The source with the saved address when none was sent, since the browser never gets it. */
  const complete = async (source: z.infer<typeof sourceRequest>, saved?: StoredList): Promise<StoredSource> => {
    if (source.kind !== 'address') return source;
    const url = source.url ?? (saved?.source.kind === 'address' ? saved.source.url : undefined);
    if (!url) throw new HttpError(422, 'Enter the address of the list');
    if (source.url) await checkAddress(source.url);
    return { ...source, url };
  };

  /** What a list points at can be gone by the time it is saved. */
  const checkChoices = ({ name, profileId, rootFolderId }: z.infer<typeof listRequest>, id?: string) => {
    if (lists.store.all().some((l) => l.id !== id && l.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `There already is a list called ${name}`);
    if (profileId !== null && !hasProfile(app.db, profileId)) throw new HttpError(422, 'That quality profile no longer exists');
    if (rootFolderId !== null && !app.fileStore.folders.list().some((f) => f.id === rootFolderId)) throw new HttpError(422, 'That music folder is no longer in the list');
  };

  app.get('/settings/lists', admin, async (): Promise<ListsView> => lists.view());

  app.post('/settings/lists/preview', admin, async (request): Promise<ListPreview> => {
    const { id, source, maxPerRun } = parse(previewBody, request.body);
    return upstream(async () => lists.preview(await complete(source, id ? find(id) : undefined), maxPerRun, id));
  });

  app.post('/settings/lists', admin, async (request, reply): Promise<ListsView> => {
    const body = parse(listRequest, request.body);
    return upstream(async () => {
      const source = await complete(body.source);
      checkChoices(body);
      if (lists.store.all().length >= MAX_LISTS) throw new HttpError(422, `Offbeat takes up to ${MAX_LISTS} lists`);
      const added = lists.store.add({ ...body, source });
      request.log.info({ list: added.id, kind: source.kind }, 'List added');
      lists.changed(added.id);
      reply.code(201);
      return lists.view();
    });
  });

  app.put('/settings/lists/:id', admin, async (request): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    const body = parse(listRequest, request.body);
    return upstream(async () => {
      const source = await complete(body.source, find(id));
      checkChoices(body, id);
      const saved = find(id); // it could have been removed in the time that took
      const other = JSON.stringify(source) !== JSON.stringify(saved.source);
      lists.store.replace({ id, ...body, source });
      // What the old source came to says nothing about the new one.
      if (other) lists.store.change(id, { lastRunAt: null, error: null, left: 0, suggestions: [], notFound: [] });
      // A check under way still goes by the old choices.
      const underWay = lists.forget(id);
      if (other || underWay || !saved.enabled) lists.changed(id);
      request.log.info({ list: id, enabled: body.enabled }, 'List changed');
      return lists.view();
    });
  });

  app.delete('/settings/lists/:id', admin, async (request): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    find(id);
    lists.forget(id);
    lists.store.remove(id);
    request.log.info({ list: id }, 'List removed');
    return lists.view();
  });

  app.post('/settings/lists/:id/check', admin, async (request, reply): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    if (!find(id).enabled) throw new HttpError(409, 'Turn this list on first');
    lists.check(id);
    reply.code(202);
    return lists.view();
  });

  app.post('/settings/lists/:id/suggestions', admin, async (request): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    const { mbid, action } = parse(suggestionBody, request.body);
    find(id);
    return upstream(async () => {
      const there = action === 'add' ? await lists.accept(id, mbid) : lists.refuse(id, mbid);
      if (!there) throw new HttpError(404, 'That suggestion is no longer there');
      return lists.view();
    });
  });

  app.post('/settings/lists/:id/not-found', admin, async (request): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    const { key, mbid } = parse(resolveBody, request.body);
    find(id);
    return upstream(async () => {
      if (!(await lists.answer(id, key, mbid))) throw new HttpError(404, 'That entry is no longer there');
      return lists.view();
    });
  });

  app.delete('/settings/lists/:id/not-found', admin, async (request): Promise<ListsView> => {
    const { id } = parse(idParams, request.params);
    find(id);
    lists.bringBack(id);
    return lists.view();
  });

  // Exclusions ------------------------------------------------------------------

  const exclusions = (): ListExclusionsView => ({
    // Somebody who adds a removed artist again changed their mind.
    exclusions: lists.exclusions.all().filter((e) => e.reason === 'excluded' || !(e.kind === 'artist' ? app.library.byMbid(e.mbid) : app.library.album(e.mbid)?.monitored)),
    blockedInDiscover: lists.blockedInDiscover().size,
  });

  app.get('/settings/lists/exclusions', admin, async (): Promise<ListExclusionsView> => exclusions());

  app.post('/settings/lists/exclusions', admin, async (request, reply): Promise<ListExclusionsView> => {
    lists.exclude(parse(exclusionBody, request.body));
    reply.code(201);
    return exclusions();
  });

  app.delete('/settings/lists/exclusions/:mbid', admin, async (request): Promise<ListExclusionsView> => {
    lists.allow(parse(mbidParams, request.params).mbid);
    return exclusions();
  });
};

/** Never 401, so it cannot look like an expired session. */
async function upstream<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ListProblem || error instanceof MusicBrainzNotFound || error instanceof MusicBrainzUnusable) throw new HttpError(422, error.message);
    if (error instanceof MusicBrainzError) throw new HttpError(503, error.message);
    if (isReadable(error)) throw new HttpError(422, error.message);
    throw error;
  }
}
