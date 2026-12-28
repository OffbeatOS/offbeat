import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const NEWZNAB_KEY = 'fedcba9876543210fedcba987654mnop';

export interface FakePost {
  title: string;
  guid?: string;
  size?: number;
  /** When it was posted; a month ago when left out. */
  posted?: Date;
}

const MONTH_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export const refusal = (code: number, description: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<error code="${code}" description="${escape(description)}"/>`;

/** A stand-in for a Newznab indexer. As in many real ones, errors come with HTTP 200, and links hold the key. */
export async function startFakeNewznab(port = 0) {
  const state = {
    /** What was searched for; the newest posts are the empty search. */
    queries: [] as string[],
    categories: [] as string[],
    keys: [] as string[],
    downloads: [] as string[],
    /** What a search answers with: posts, a whole body, or an HTTP status with headers. */
    results: (() => []) as (query: string) => FakePost[] | string | { status: number; headers?: Record<string, string> },
    nzb: '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>',
    /** Sends downloads on to another address. */
    redirect: null as string | null,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fake');
    const send = (body: string, status = 200, headers: Record<string, string> = {}) =>
      void res.writeHead(status, { 'content-type': 'text/xml', ...headers }).end(body);
    const self = `http://${req.headers.host}`;
    const type = url.searchParams.get('t');
    if (url.pathname !== '/api') return send('<html>Not here</html>', 404);
    if (type === 'caps') {
      return send(
        '<?xml version="1.0"?><caps><server title="Fake"/><categories><category id="2000" name="Movies"><subcat id="2040" name="HD"/></category>' +
          '<category id="3000" name="Audio"><subcat id="3010" name="MP3"/><subcat id="3040" name="Lossless"/></category></categories></caps>',
      );
    }
    const key = url.searchParams.get('apikey') ?? '';
    state.keys.push(key);
    if (key !== NEWZNAB_KEY) return send(refusal(100, `Incorrect user credentials (${key})`));
    if (type === 'get') {
      state.downloads.push(url.searchParams.get('id') ?? '');
      if (state.redirect) return send('', 302, { location: state.redirect });
      return send(state.nzb);
    }
    const query = url.searchParams.get('q') ?? '';
    // Checking the key asks for one post.
    if (url.searchParams.get('limit') !== '1') state.queries.push(query);
    state.categories.push(url.searchParams.get('cat') ?? '');
    const answer = state.results(query);
    if (typeof answer === 'string') return send(answer);
    if (!Array.isArray(answer)) return send('', answer.status, answer.headers);
    const items = answer.map(({ title, guid = `https://details.example/${encodeURIComponent(title)}`, size = 60 * 1024 * 1024, posted = MONTH_AGO }) => {
      const link = `${self}/api?t=get&id=${encodeURIComponent(guid)}&apikey=${NEWZNAB_KEY}`;
      return `<item><title><![CDATA[${title}]]></title><guid isPermaLink="true">${escape(guid)}</guid><link>${escape(link)}</link>
        <pubDate>${new Date().toUTCString()}</pubDate><enclosure url="${escape(link)}" length="${size}" type="application/x-nzb"/>
        <newznab:attr name="category" value="3000"/><newznab:attr name="size" value="${size}"/><newznab:attr name="usenetdate" value="${posted.toUTCString()}"/></item>`;
    });
    send(
      `<?xml version="1.0" encoding="utf-8"?><!-- fake --><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Fake</title>${items.join('')}</channel></rss>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
