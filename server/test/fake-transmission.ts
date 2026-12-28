import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type FakeTorrent, drop, fakeTorrents, take } from './torrents.js';

export const TRANSMISSION_LOGIN = { username: 'transmission', password: 'transmission-secret' };

/** A stand-in for Transmission's RPC: a 409 that hands out the session id, and only the fields that were asked for. */
export async function startFakeTransmission(port = 0) {
  const state = Object.assign(fakeTorrents(), { sessionId: 'first' });
  const describe = (t: FakeTorrent): Record<string, unknown> => ({
    hashString: t.hash, name: t.name, labels: [t.category],
    status: { downloading: 4, stalled: 4, metadata: 4, queued: 3, paused: 0, error: 0, moving: 2, seeding: 6, stopped: 0 }[t.state],
    // It calls a magnet link that is still being looked up complete: nothing of nothing.
    percentDone: t.state === 'metadata' ? 1 : t.progress,
    metadataPercentComplete: t.state === 'metadata' ? 0 : 1,
    rateDownload: t.state === 'downloading' ? 1000 : 0,
    eta: t.state === 'downloading' ? t.eta : -1,
    error: t.state === 'error' ? 3 : 0,
    errorString: t.state === 'error' ? 'No space left on device (/downloads/private)' : '',
    downloadDir: t.folder, uploadRatio: t.progress < 1 ? -1 : t.ratio, secondsSeeding: t.seeding, addedDate: t.added,
  });
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      state.addresses.push(req.url!);
      if (state.down) return void res.writeHead(500).end('down');
      if (req.url !== '/transmission/rpc') return void res.writeHead(404).end();
      const login = `Basic ${Buffer.from(`${TRANSMISSION_LOGIN.username}:${TRANSMISSION_LOGIN.password}`).toString('base64')}`;
      if (req.headers.authorization !== login) return void (state.logins++, res.writeHead(401).end('<h1>401</h1>'));
      if (req.headers['x-transmission-session-id'] !== state.sessionId) return void res.writeHead(409, { 'X-Transmission-Session-Id': state.sessionId }).end('<h1>409</h1>');
      const { method, arguments: args } = JSON.parse(Buffer.concat(chunks).toString()) as { method: string; arguments: Record<string, unknown> };
      state.calls.push(method);
      const send = (result: string, body: object = {}) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result, arguments: body }));
      switch (method) {
        case 'session-get':
          return void send('success', { version: '4.0.6 (38c164933e)' });
        case 'torrent-get': {
          const fields = args.fields as string[];
          const found = state.torrents.filter((t) => (args.ids as string[]).includes(t.hash));
          return void send('success', { torrents: found.map((t) => Object.fromEntries(Object.entries(describe(t)).filter(([key]) => fields.includes(key)))) });
        }
        case 'torrent-add': {
          if (state.dropAdd) return;
          if (state.refuse) return void send('invalid or corrupt torrent file');
          const given = args.metainfo ? { content: Buffer.from(args.metainfo as string, 'base64') } : { uri: args.filename as string };
          const taken = take(state, given, (args.labels as string[])[0]!);
          if (state.stallAdd) return;
          return void send('success', { [taken ? 'torrent-added' : 'torrent-duplicate']: { hashString: (taken ?? state.torrents[0]!).hash, id: 1, name: 'x' } });
        }
        case 'torrent-remove':
          for (const hash of args.ids as string[]) drop(state, hash, args['delete-local-data'] === true);
          return void send('success');
        default:
          return void send('method name not recognized');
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
