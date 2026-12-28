import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { refusal } from './fake-newznab.js';

export const TORZNAB_KEY = 'abcdefghijklmnopqrstuvwxyztorzkey';
export const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';
/** With a passkey, as private sites have in theirs. */
export const MAGNET = `magnet:?xt=urn:btih:${INFO_HASH}&dn=Some+Album&tr=https%3A%2F%2Ftracker.example%2FPASSKEY%2Fannounce`;
export const TORRENT = 'd8:announce35:https://tracker.example/PASSKEY/ann4:infod6:lengthi1e4:name1:xee';
/** Where Jackett has a site's feed, as its Copy Torznab Feed button gives it. */
export const FEED = '/api/v2.0/indexers/site/results/torznab';

export interface FakeTorrent {
  title: string;
  guid?: string;
  size?: number;
  /** Null when the site does not say. */
  seeders?: number | null;
  posted?: Date;
  /** `file` is a download address; `magnet` only a magnet link; `both` has each. */
  link?: 'file' | 'magnet' | 'both';
  infoHash?: string;
}

const MONTH_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** A stand-in for one site in Jackett. As in the real one, the limit is ignored and download links hold the key. */
export async function startFakeTorznab(port = 0) {
  const state = {
    queries: [] as string[],
    downloads: [] as string[],
    results: (() => []) as (query: string) => FakeTorrent[] | string,
    /** What a download answers with: a file, or a status. */
    file: TORRENT as string | number,
    /** Sends downloads on to another address, or to a magnet link. */
    redirect: null as string | null,
    /** A service without keys, as some are. */
    open: false,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fake');
    const send = (body: string, status = 200, headers: Record<string, string> = {}) =>
      void res.writeHead(status, { 'content-type': 'application/xml', ...headers }).end(body);
    if (url.pathname === '/dl/site/') {
      if (url.searchParams.get('jackett_apikey') !== TORZNAB_KEY) return send('', 401);
      state.downloads.push(url.searchParams.get('file') ?? '');
      if (state.redirect) return send('', 302, { location: state.redirect });
      return typeof state.file === 'number' ? send('', state.file) : send(state.file);
    }
    if (url.pathname !== `${FEED}/api`) return send('Not here', 404);
    if (!state.open && url.searchParams.get('apikey') !== TORZNAB_KEY) return send(refusal(100, 'Invalid API Key'));
    if (url.searchParams.get('t') === 'caps') {
      return send('<?xml version="1.0"?><caps><categories><category id="3000" name="Audio"><subcat id="3040" name="Audio/Lossless"/></category><category id="100031" name="Vinyl rips (music)"/><category id="2000" name="Movies"/></categories></caps>');
    }
    const query = url.searchParams.get('q') ?? '';
    if (url.searchParams.get('limit') !== '1') state.queries.push(query);
    const answer = state.results(query);
    if (typeof answer === 'string') return send(answer);
    const items = answer.map(({ title, guid = `https://site.example/${encodeURIComponent(title)}`, size = 60 * 1024 * 1024, seeders = 12, posted = MONTH_AGO, link = 'file', infoHash }) => {
      const download = link === 'magnet' ? MAGNET : `http://${req.headers.host}/dl/site/?jackett_apikey=${TORZNAB_KEY}&path=SECRET&file=${encodeURIComponent(title)}`;
      const attr = (name: string, value: string | number) => `<torznab:attr name="${name}" value="${escape(String(value))}"/>`;
      return `<item><title>${escape(title)}</title><guid>${escape(guid)}</guid><pubDate>${posted.toUTCString()}</pubDate><size>${size}</size>
        <link>${escape(download)}</link><enclosure url="${escape(download)}" length="${size}" type="application/x-bittorrent"/>
        ${attr('category', 3000)}${seeders === null ? '' : attr('seeders', seeders)}${infoHash ? attr('infohash', infoHash) : ''}${link === 'file' ? '' : attr('magneturl', MAGNET)}</item>`;
    });
    send(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Site</title>${items.join('')}</channel></rss>`);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    origin,
    url: `${origin}${FEED}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
