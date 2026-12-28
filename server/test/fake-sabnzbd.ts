import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const SABNZBD_KEY = 'fedcba9876543210fedcba9876sabkey';

export interface FakeJob {
  id: string;
  name: string;
  category: string;
  nzb: string;
  /** A queue status, or a history one once `finished` is set. */
  status: string;
  finished?: boolean;
  mb: number;
  mbleft: number;
  timeleft?: string;
  fail_message?: string;
  storage?: string;
}

/** A stand-in for SABnzbd: takes NZB files and keeps them where the test puts them. */
export async function startFakeSabnzbd(port = 0) {
  const state = { jobs: [] as FakeJob[], /** Every NZB taken so far. */ added: 0, /** History deletes asked to take files along. */ filesDeleted: 0, addresses: [] as string[], paused: false, down: false, refuse: false, stall: false, /** Never answers the next release: `take` keeps it all the same. */ stallAdd: null as 'take' | 'drop' | null };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const send = (status: number, body: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
      state.addresses.push(req.url!);
      if (state.stall) return; // no answer at all
      if (state.down) return void send(500, 'down');
      if (req.url !== '/api' && req.url !== '/sabnzbd/api') return void send(404, 'nope');
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      const get = (name: string) => String(form.get(name) ?? '');
      if (get('apikey') !== SABNZBD_KEY) return void send(403, 'API Key Incorrect');
      const ids = get('nzo_ids').split(',');
      const mine = (finished: boolean) => state.jobs.filter((j) => !!j.finished === finished && (!get('nzo_ids') || ids.includes(j.id)));
      switch (get('mode')) {
        case 'get_cats':
          return void send(200, { categories: ['*', 'movies', 'music'] });
        case 'addfile': {
          if (state.stallAdd === 'drop') return;
          if (state.refuse) return void send(200, { status: false, nzo_ids: [] });
          const id = `SABnzbd_nzo_${++state.added}`;
          const nzb = await (form.get('name') as File).text();
          state.jobs.push({ id, name: get('nzbname'), category: get('cat'), nzb, status: 'Downloading', mb: 400, mbleft: 400 });
          if (state.stallAdd) return;
          return void send(200, { status: true, nzo_ids: [id] });
        }
        case 'queue':
          if (get('name') === 'delete') {
            state.jobs = state.jobs.filter((j) => j.finished || j.id !== get('value'));
            return void send(200, { status: true, nzo_ids: [get('value')] });
          }
          return void send(200, {
            queue: {
              paused: state.paused,
              // Numbers come as text, as in the real one.
              slots: mine(false).map((j) => ({
                nzo_id: j.id,
                filename: j.name,
                cat: j.category,
                status: j.status,
                mb: j.mb.toFixed(2),
                mbleft: j.mbleft.toFixed(2),
                timeleft: j.timeleft ?? '0:00:00',
              })),
            },
          });
        case 'history':
          if (get('name') === 'delete') {
            if (get('del_files') === '1') state.filesDeleted++;
            state.jobs = state.jobs.filter((j) => !j.finished || j.id !== get('value'));
            return void send(200, { status: true });
          }
          return void send(200, {
            history: {
              slots: mine(true).map((j) => ({
                nzo_id: j.id,
                name: j.name,
                category: j.category,
                status: j.status,
                fail_message: j.fail_message ?? '',
                storage: j.storage ?? '',
              })),
            },
          });
        default:
          return void send(200, { status: false, error: 'not implemented' });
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
