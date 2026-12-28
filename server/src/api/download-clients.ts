import { DOWNLOAD_CLIENT_NAMES, type DownloadClientsView, type PathMap } from '@offbeat/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { DownloadClientError } from '../downloads/client.js';
import { type StoredClient, connect, loadClients, newClientId, saveClients, suggestedPathMap, toClientView } from '../downloads/clients.js';
import { normalizeNzbgetUrl } from '../integrations/nzbget/client.js';
import { normalizeSabnzbdUrl } from '../integrations/sabnzbd/client.js';
import { overlaps, trimSlashes } from '../music/paths.js';
import { resolved } from '../music/root-folders.js';
import { HttpError, parse } from './errors.js';
import { usableFolder } from './library-settings.js';

const pathText = z.string().trim().min(1).max(1024);
const body = z.object({
  kind: z.enum(['sabnzbd', 'nzbget']),
  name: z.string().trim().min(1, 'enter a name').max(60),
  url: z.string().trim().min(1, 'enter the address').max(500),
  apiKey: z.string().trim().min(1).max(200).optional(),
  username: z.string().trim().max(200).optional(),
  password: z.string().max(200).optional(),
  category: z.string().trim().min(1, 'enter a category').max(100),
  priority: z.number().int().min(1).max(50),
  enabled: z.boolean(),
  pathMap: z.object({ remote: pathText, local: pathText }).nullable(),
});
type Body = z.infer<typeof body>;
const params = z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'not a download client id') });

/** The programs that download, and where each puts its files. Admins only. */
export const downloadClientRoutes: FastifyPluginAsync<{ timeoutMs?: number }> = async (app, { timeoutMs }) => {
  const admin = { config: { role: 'admin' as const } };
  const view = (): DownloadClientsView => ({
    clients: loadClients(app.settings).map(toClientView),
    suggestedPathMap: suggestedPathMap(app.settings),
  });

  app.get('/settings/download-clients', admin, async () => view());

  app.post('/settings/download-clients', admin, async (request, reply) => {
    const input = parse(body, request.body);
    const added = await checked(input, null);
    // Read again: another change may have been saved while the client was asked.
    const clients = loadClients(app.settings);
    unusedName(added.name, clients);
    saveClients(app.settings, [...clients, { ...added, id: newClientId(added.kind, clients) }]);
    request.log.info({ client: added.name, kind: added.kind }, 'Download client connected');
    return reply.code(201).send(view());
  });

  app.put('/settings/download-clients/:id', admin, async (request) => {
    const { id } = parse(params, request.params);
    const input = parse(body, request.body);
    const saved = find(id);
    if (input.kind !== saved.kind) throw new HttpError(422, 'Add a new download client to use another program');
    const changed = await checked(input, saved);
    find(id);
    const clients = loadClients(app.settings);
    unusedName(changed.name, clients.filter((client) => client.id !== id));
    saveClients(app.settings, clients.map((client) => (client.id === id ? changed : client)));
    request.log.info({ client: changed.name, kind: changed.kind }, 'Download client changed');
    return view();
  });

  app.delete('/settings/download-clients/:id', admin, async (request) => {
    const { id } = parse(params, request.params);
    const { name } = find(id);
    app.downloads.clientForgotten(id);
    saveClients(app.settings, loadClients(app.settings).filter((client) => client.id !== id));
    request.log.info({ client: name }, 'Download client disconnected');
    return view();
  });

  function find(id: string): StoredClient {
    const client = loadClients(app.settings).find((c) => c.id === id);
    if (!client) throw new HttpError(404, 'That download client is no longer connected');
    return client;
  }

  /** What to store, once the client itself agrees. One that is off is not asked: it may be down for good. */
  async function checked(input: Body, saved: StoredClient | null): Promise<StoredClient> {
    try {
      const next = withCredentials(input, saved);
      const samePaths = saved?.pathMap?.remote === input.pathMap?.remote && saved?.pathMap?.local === input.pathMap?.local;
      if (input.pathMap && !samePaths) next.pathMap = await checkedPaths(input.pathMap, input.kind);
      if (!input.enabled) return next;
      const categories = await connect(next, timeoutMs).categories();
      const category = categories.find((c) => c.toLowerCase() === input.category.toLowerCase());
      if (!category) {
        const named = categories.filter((c) => c !== '*');
        const where = input.kind === 'sabnzbd' ? 'Add it there under Config, Categories.' : 'Add it there under Settings, Categories.';
        throw new HttpError(
          422,
          `${DOWNLOAD_CLIENT_NAMES[input.kind]} has no category called ${input.category}. ${named.length ? `It has: ${named.join(', ')}.` : where}`,
        );
      }
      return { ...next, category };
    } catch (error) {
      if (error instanceof DownloadClientError) throw new HttpError(422, error.message);
      throw error;
    }
  }

  async function checkedPaths({ remote, local }: PathMap, kind: Body['kind']): Promise<PathMap> {
    if (!/^(\/|[a-z]:[\\/]|\\\\)/i.test(remote) || /^(\/+|[a-z]:[\\/]*)$/i.test(remote)) {
      const name = DOWNLOAD_CLIENT_NAMES[kind];
      throw new HttpError(400, `Enter the full path of ${name}'s completed downloads folder, as ${name} sees it (for example /downloads/complete).`);
    }
    const folder = await usableFolder(app.fileStore.folders, local, 'The downloads folder');
    const real = await resolved(folder);
    for (const root of app.fileStore.folders.list()) {
      if (overlaps(real, await resolved(root.path))) {
        throw new HttpError(400, `Finished downloads and music need separate folders, and neither can be inside the other. ${root.path} is a music folder.`);
      }
    }
    return { remote: trimSlashes(remote), local: folder };
  }
};

/** A saved key or password only ever goes to the address it was saved for. */
function withCredentials(input: Body, saved: StoredClient | null): StoredClient {
  const { name, category, priority, enabled, pathMap } = input;
  const common = { id: saved?.id ?? '', name, category, priority, enabled, pathMap };
  if (input.kind === 'sabnzbd') {
    const url = normalizeSabnzbdUrl(input.url);
    const apiKey = input.apiKey ?? (saved?.kind === 'sabnzbd' && saved.url === url ? saved.apiKey : undefined);
    if (!apiKey) throw new HttpError(422, 'Enter the API key for this address');
    return { ...common, kind: 'sabnzbd', url, apiKey };
  }
  const url = normalizeNzbgetUrl(input.url);
  const username = input.username ?? '';
  const password = input.password ?? (saved?.kind === 'nzbget' && saved.url === url && saved.username === username ? saved.password : undefined);
  if (password === undefined) throw new HttpError(422, 'Enter the password for this address and username');
  return { ...common, kind: 'nzbget', url, username, password };
}

function unusedName(name: string, others: StoredClient[]) {
  if (others.some((client) => client.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(422, `Another download client is called ${name}. Choose a different name.`);
  }
}
