import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type FakeTorrent, drop, fakeTorrents, take } from './torrents.js';

export const DELUGE_LOGIN = { password: 'deluge-secret' };

/** A stand-in for the JSON-RPC of Deluge's Web UI: errors with HTTP 200, and a daemon it may not be connected to. */
export async function startFakeDeluge(port = 0) {
  const state = Object.assign(fakeTorrents(), {
    labels: ['movies', 'music'] as string[] | null,
    cookies: new Set<string>(),
    connected: true,
    hosts: [['host1', '127.0.0.1', 58846, 'Online']] as unknown[][],
    /** Deluge 1.3 calls the folder `save_path`. */
    old: false,
  });
  const describe = (t: FakeTorrent): Record<string, unknown> => ({
    name: t.name,
    state: { downloading: 'Downloading', stalled: 'Downloading', metadata: 'Downloading', queued: 'Queued', paused: 'Paused', error: 'Error', moving: 'Moving', seeding: 'Seeding', stopped: 'Paused' }[t.state],
    progress: t.progress * 100, is_finished: t.progress >= 1, eta: t.state === 'downloading' ? t.eta : 0, ratio: t.progress < 1 ? -1 : t.ratio, seeding_time: t.seeding, time_added: t.added + 0.25,
    download_payload_rate: t.state === 'downloading' ? 1000 : 0, message: 'OK',
    ...(state.old ? { save_path: t.folder } : { download_location: t.folder }),
  });
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      state.addresses.push(req.url!);
      if (state.down) return void res.writeHead(500).end('down');
      if (req.url !== '/json') return void res.writeHead(404).end();
      const { method, params, id } = JSON.parse(Buffer.concat(chunks).toString()) as { method: string; params: unknown[]; id: number };
      state.calls.push(method);
      const answer = (result: unknown, error: object | null = null) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, result, error }));
      const failed = (message: string, code = 4) => answer(null, { message, code });
      if (method === 'auth.login') {
        state.logins++;
        if (params[0] !== DELUGE_LOGIN.password) return void answer(false);
        state.cookies.add(`d${state.logins}`);
        res.setHeader('set-cookie', `_session_id=d${state.logins}; Expires=Thu, 01 Jan 2099 00:00:00 GMT; Path=/json`);
        return void answer(true);
      }
      if (!state.cookies.has(/_session_id=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '')) return void failed('Not authenticated', 1);
      if (method === 'web.connected') return void answer(state.connected);
      if (method === 'web.get_hosts') return void answer(state.hosts);
      if (method === 'web.connect') return void ((state.connected = params[0] === 'host1'), answer([]));
      if (!state.connected) return void failed('Unknown method', 2);
      switch (method) {
        case 'core.get_enabled_plugins':
          return void answer(state.labels ? ['Label', 'Stats'] : ['Stats']);
        case 'label.get_labels':
          return void answer(state.labels);
        case 'label.set_torrent':
          if (!state.labels?.includes(params[1] as string)) return void failed('Unknown Label');
          state.torrents.find((t) => t.hash === params[0])!.category = params[1] as string;
          return void answer(null);
        case 'core.get_session_state':
          return void answer(state.torrents.map((t) => t.hash));
        case 'core.get_torrents_status': {
          const [{ id: ids }, keys] = params as [{ id: string[] }, string[]];
          if (ids.some((hash) => !state.torrents.some((t) => t.hash === hash))) return void failed('KeyError');
          const some = state.torrents.filter((t) => ids.includes(t.hash));
          return void answer(Object.fromEntries(some.map((t) => [t.hash, Object.fromEntries(Object.entries(describe(t)).filter(([key]) => keys.includes(key)))])));
        }
        case 'core.add_torrent_file':
        case 'core.add_torrent_magnet': {
          if (state.dropAdd) return;
          if (state.refuse) return void failed('Unable to add torrent, decoding filedump failed');
          const taken = take(state, method.endsWith('file') ? { content: Buffer.from(params[1] as string, 'base64') } : { uri: params[0] as string }, '');
          if (state.stallAdd) return;
          return void (taken ? answer(taken.hash) : failed('Torrent already in session'));
        }
        case 'core.remove_torrent':
          if (!state.torrents.some((t) => t.hash === params[0])) return void failed('InvalidTorrentError');
          drop(state, params[0] as string, params[1] === true);
          return void answer(true);
        default:
          return void failed('Unknown method', 2);
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
