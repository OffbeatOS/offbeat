import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const NZBGET_LOGIN = { username: 'nzbget', password: 'tegbzn6789-secret' };

export interface FakeItem {
  NZBID: number;
  NZBName: string;
  Category: string;
  Status: string;
  DestDir: string;
  FinalDir: string;
  FileSizeMB: number;
  RemainingSizeMB: number;
  Parameters: { Name: string; Value: string }[];
  nzb: string;
  dupeMode: string;
}

/** A stand-in for NZBGet's JSON-RPC API: positional parameters only, errors with HTTP 200, a 401 for a wrong login. */
export async function startFakeNzbget(port = 0) {
  const state = {
    queue: [] as FakeItem[],
    history: [] as FakeItem[],
    calls: [] as string[],
    addresses: [] as string[],
    version: '25.3',
    paused: false,
    rate: 0,
    down: false,
    refuse: false,
    /** Takes the next release, and then never answers. */
    stallAppend: false,
  };
  let last = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      state.addresses.push(req.url!);
      if (state.down) return void res.writeHead(500).end('down');
      if (req.url !== '/jsonrpc') return void res.writeHead(404).end();
      const login = `Basic ${Buffer.from(`${NZBGET_LOGIN.username}:${NZBGET_LOGIN.password}`).toString('base64')}`;
      if (req.headers.authorization !== login) return void res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="NZBGet"' }).end();
      const { method, params } = JSON.parse(Buffer.concat(chunks).toString()) as { method: string; params: unknown[] };
      state.calls.push(method === 'editqueue' ? String(params[0]) : method);
      const send = (body: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '1.1', ...body }));
      const invalid = (what: string) => send({ error: { name: 'JSONRPCError', code: 2, message: `Invalid parameter (${what})` } });
      switch (method) {
        case 'version':
          return void send({ result: state.version });
        case 'config':
          return void send({ result: [{ Name: 'MainDir', Value: '/downloads' }, { Name: 'Category1.Name', Value: 'Movies' }, { Name: 'Category2.Name', Value: 'Music' }, { Name: 'Category2.DestDir', Value: '' }] });
        case 'status':
          return void send({ result: { DownloadPaused: state.paused, DownloadRate: state.rate } });
        case 'listgroups':
          return void send({ result: state.queue });
        case 'history':
          return void send({ result: state.history });
        case 'append': {
          const [filename, content, category, priority, top, paused, dupeKey, dupeScore, dupeMode, ...rest] = params;
          if (typeof filename !== 'string' || typeof content !== 'string' || typeof category !== 'string' || typeof priority !== 'number') return void invalid('Filename');
          if (typeof top !== 'boolean' || typeof paused !== 'boolean' || typeof dupeKey !== 'string' || typeof dupeScore !== 'number') return void invalid('AddPaused');
          if (!/^(score|all|force)$/i.test(String(dupeMode))) return void invalid('DupeMode');
          if (state.refuse) return void send({ result: 0 });
          // Read as the real one does: every string that is left, two at a time.
          const strings = rest.flat() as string[];
          const Parameters = strings.flatMap((name, i) => (i % 2 ? [] : [{ Name: name, Value: strings[i + 1]! }]));
          const name = filename.replace(/\.nzb$/, '');
          state.queue.push({
            NZBID: ++last, NZBName: name, Category: category, Status: 'QUEUED', DestDir: `/downloads/inter/${name}.#${last}`, FinalDir: '',
            FileSizeMB: 400, RemainingSizeMB: 400, Parameters, nzb: Buffer.from(content, 'base64').toString(), dupeMode: String(dupeMode),
          });
          if (state.stallAppend) return;
          return void send({ result: last });
        }
        case 'editqueue': {
          const [command, param, ids] = params;
          if (typeof command !== 'string' || typeof param !== 'string' || !Array.isArray(ids)) return void invalid('Command');
          const list = command === 'GroupFinalDelete' ? 'queue' : command === 'HistoryFinalDelete' ? 'history' : null;
          const before = list ? state[list].length : 0;
          if (list) state[list] = state[list].filter((item) => !ids.includes(item.NZBID));
          return void send({ result: !!list && state[list].length < before });
        }
        default:
          return void send({ error: { name: 'JSONRPCError', code: 1, message: 'Invalid procedure' } });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The newest download is over, and moves to the history. */
    finish: (over: Partial<FakeItem> = {}) => {
      const item = state.queue.pop()!;
      state.history.unshift({ ...item, Status: 'SUCCESS/UNPACK', ...over });
    },
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
