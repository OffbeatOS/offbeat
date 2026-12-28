import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type FakeTorrent, drop, fakeTorrents, take } from './torrents.js';

export const QBITTORRENT_LOGIN = { username: 'admin', password: 'qbittorrent-secret' };

/** A stand-in for qBittorrent's Web API: a login cookie, form posts, and 403 without the cookie. */
export async function startFakeQbittorrent(port = 0) {
  const state = Object.assign(fakeTorrents(), {
    version: '2.11.4',
    categories: ['movies', 'music'],
    cookies: new Set<string>(),
    banned: false,
    /** qBittorrent 5 answers a torrent it has with 409, older ones with "Fails." */
    conflicts: false,
    /** The torrent's files lie loose in the downloads folder. */
    loose: false,
    /** Which name a state has: qBittorrent 5 says "stopped" for "paused". */
    five: true,
  });
  const stateName = (t: FakeTorrent) => {
    const off = state.five ? 'stopped' : 'paused';
    return { downloading: 'downloading', stalled: 'stalledDL', queued: 'queuedDL', paused: `${off}DL`, error: 'error', moving: 'moving', seeding: 'stalledUP', stopped: `${off}UP`, metadata: 'metaDL' }[t.state];
  };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      state.addresses.push(req.url!);
      const send = (status: number, body: unknown = '') => res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
      if (state.down) return void send(500, 'down');
      const path = req.url!.replace(/^\/api\/v2/, '');
      if (path === req.url) return void send(404, 'Not Found');
      const form = req.method === 'POST' ? await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData() : new FormData();
      const get = (name: string) => String(form.get(name) ?? '');
      state.calls.push(path);
      if (path === '/auth/login') {
        state.logins++;
        if (state.banned) return void send(403, 'Your IP address has been banned after too many failed authentication attempts.');
        if (get('username') !== QBITTORRENT_LOGIN.username || get('password') !== QBITTORRENT_LOGIN.password) return void send(200, 'Fails.');
        const sid = `s${state.logins}`;
        state.cookies.add(sid);
        res.setHeader('set-cookie', `SID=${sid}; HttpOnly; path=/`);
        return void send(200, 'Ok.');
      }
      if (!state.cookies.has(/SID=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '')) return void send(403, 'Forbidden');
      switch (path) {
        case '/app/webapiVersion':
          return void send(200, state.version);
        case '/torrents/categories':
          return void send(200, Object.fromEntries(state.categories.map((name) => [name, { name, savePath: '' }])));
        case '/torrents/info': {
          const hashes = get('hashes').split('|');
          return void send(200, state.torrents.filter((t) => hashes.includes(t.hash)).map((t) => ({
            hash: t.hash, name: t.name, category: t.category, state: stateName(t), progress: t.progress, eta: t.state === 'downloading' ? t.eta : 8_640_000, ratio: t.ratio,
            seeding_time: t.seeding, added_on: t.added, save_path: t.folder, content_path: state.loose ? t.folder : `${t.folder}/${t.name}`,
          })));
        }
        case '/torrents/add': {
          if (state.dropAdd) return;
          if (state.refuse) return void send(415, 'Torrent file is not valid.');
          if (get('contentLayout') !== 'Subfolder') return void send(400, 'the test expects a folder of its own');
          const file = form.get('torrents') as File | null;
          const taken = take(state, file ? { content: Buffer.from(await file.arrayBuffer()) } : { uri: get('urls') }, get('category'));
          if (state.stallAdd) return;
          return void (taken ? send(200, 'Ok.') : state.conflicts ? send(409, 'Conflict') : send(200, 'Fails.'));
        }
        case '/torrents/delete':
          for (const hash of get('hashes').split('|')) drop(state, hash, get('deleteFiles') === 'true');
          return void send(200);
        default:
          return void send(404, 'Not Found');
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
