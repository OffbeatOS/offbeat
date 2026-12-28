import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const PROWLARR_KEY = '0123456789abcdef0123456789abwxyz';

/** A stand-in for Prowlarr: checks the key, and answers searches from `results`. */
export async function startFakeProwlarr(port = 0) {
  const state = {
    queries: [] as string[],
    keys: [] as string[],
    /** What the indexer hands over for a download. */
    nzb: '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>',
    /** Sends downloads on to another address, as for torrents that only have a magnet link. */
    redirect: null as string | null,
    downloads: [] as string[],
    /** What a search answers with; a number is an HTTP error. */
    results: (() => []) as (query: string) => object[] | number,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fake');
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    // As in Prowlarr, a download carries the key in its address.
    if (url.pathname === '/1/download' && url.searchParams.get('apikey') === PROWLARR_KEY) {
      state.downloads.push(url.searchParams.get('file') ?? '');
      if (state.redirect) return void res.writeHead(301, { location: state.redirect }).end();
      return void res.writeHead(200, { 'content-type': 'application/x-nzb' }).end(state.nzb);
    }
    state.keys.push(String(req.headers['x-api-key']));
    if (req.headers['x-api-key'] !== PROWLARR_KEY) return void send(401, {});
    if (url.pathname === '/api/v1/system/status') return void send(200, { appName: 'Prowlarr', version: '2.0.0' });
    if (url.pathname === '/api/v1/indexer') {
      return void send(200, [
        { id: 2, name: 'Zed', enable: true },
        { id: 1, name: 'Alpha', enable: true },
        { id: 3, name: 'Off', enable: false },
      ]);
    }
    if (url.pathname === '/api/v1/search') {
      const query = url.searchParams.get('query') ?? '';
      state.queries.push(query);
      const answer = state.results(query);
      return void (typeof answer === 'number' ? send(answer, {}) : send(200, answer));
    }
    send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

/** A release as Prowlarr returns it, including the addresses that must never reach the browser. */
export const prowlarrRelease = (title: string, over: object = {}) => ({
  guid: `https://indexer.example/details/${encodeURIComponent(title)}?apikey=SECRET`,
  downloadUrl: `http://prowlarr/1/download?apikey=${PROWLARR_KEY}&link=SECRET&file=${encodeURIComponent(title)}`,
  title,
  indexer: 'Alpha',
  indexerId: 1,
  protocol: 'usenet',
  size: 400 * 1024 * 1024,
  age: 30,
  ...over,
});
