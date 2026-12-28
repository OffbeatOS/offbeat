import type { IndexerCategory } from '@offbeat/shared';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { IndexerError, IndexerLimited, type IndexerPost } from '../../indexers/source.js';
import { type Fetched, follow } from '../../indexers/torrent-file.js';
import { USER_AGENT } from '../../version.js';
import { ResponseTooLarge, fetchBuffered } from '../http.js';
import { type XmlNode, childrenOf, parseXml, textOf } from './xml.js';

/** An indexer call that failed. Messages name the indexer. */
export class NewznabError extends IndexerError {}

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_POSTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long to wait when a limit is hit and the indexer does not say. A burst passes sooner than a daily limit. */
const BUSY_MS = 10 * 60 * 1000;
const USED_UP_MS = 60 * 60 * 1000;

export interface NewznabOptions {
  /** What the person calls it, for messages. */
  name: string;
  url: string;
  apiKey: string;
  categories: number[];
  timeoutMs?: number;
}

export type NewznabPost = Pick<IndexerPost, 'guid' | 'title' | 'sizeBytes' | 'postedAt' | 'ageDays' | 'downloadUrl'> & Partial<Pick<IndexerPost, 'seeders' | 'magnetUrl' | 'infoHash'>>;

/** `http(s)://host[:port][/base]`, from whatever was pasted, without `/api` and anything after it. */
export function normalizeNewznabUrl(raw: string, example = 'https://api.indexer.example'): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new NewznabError(`Enter a full address, for example ${example}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new NewznabError('The address must start with http:// or https://');
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/api$/i, '')}`;
}

/**
 * One Usenet indexer, through the Newznab API most of them share. The API takes the key in the
 * address, so no address, and no error that could hold one, ever leaves this class.
 */
export class NewznabClient {
  readonly baseUrl: string;
  /** What the API is called, for messages. */
  protected readonly api: string = 'Newznab';
  protected readonly defaultTimeoutMs: number = TIMEOUT_MS;

  constructor(protected readonly options: NewznabOptions) {
    this.baseUrl = normalizeNewznabUrl(options.url);
  }

  /** Posts with these words in their name. */
  search(query: string): Promise<NewznabPost[]> {
    return this.posts({ q: query });
  }

  /** The newest posts in the chosen categories: a search for nothing in particular. */
  latest(): Promise<NewznabPost[]> {
    return this.posts({});
  }

  /** Whether the key works, by asking for one post. */
  async check(): Promise<number> {
    return (await this.posts({}, 1)).length;
  }

  /** The music categories it has, for choosing. */
  async musicCategories(): Promise<IndexerCategory[]> {
    const caps = await this.ask({ t: 'caps' });
    return childrenOf(childrenOf(caps, 'categories')[0], 'category')
      .flatMap((c) => [c, ...childrenOf(c, 'subcat').map((sub) => ({ attrs: new Map([...sub.attrs, ['parent', c.attrs.get('id') ?? '']]) }))])
      .map(({ attrs }) => ({ id: Number(attrs.get('id')), name: attrs.get('name') ?? '', parent: Number(attrs.get('parent') ?? attrs.get('id')) }))
      .filter((c) => Number.isInteger(c.id) && (Math.floor(c.parent / 1000) === 3 || /music|audio|flac|mp3|lossless/i.test(c.name)))
      .map(({ id, name }) => ({ id, name: this.clean(name) }));
  }

  /** The file of a post: an NZB here. */
  async file(post: Pick<IndexerPost, 'downloadUrl' | 'magnetUrl'>): Promise<ReleaseFile> {
    const { name } = this.options;
    if (!post.downloadUrl) throw new NewznabError(`${name} gave no download for this release`);
    const got = await this.download(post.downloadUrl);
    if (!('content' in got) || !/<nzb\b/i.test(beginning(got.content))) throw new NewznabError(`${name} did not send an NZB file for this release. Choose another.`);
    return { kind: 'nzb', content: got.content };
  }

  /** What an address the indexer gave leads to. Throws when the indexer refuses. */
  protected async download(address: string): Promise<{ content: Uint8Array<ArrayBuffer> } | { magnet: string }> {
    const got: Fetched = await follow(
      address,
      new URL(this.baseUrl).origin,
      (url) => this.fetch(url),
      (why) => new NewznabError(why === 'unsafe' ? `${this.options.name} gave a download address Offbeat cannot use` : `${this.options.name} keeps sending this download to another address`),
    );
    if ('magnet' in got) return got;
    const content = new Uint8Array(await got.response.arrayBuffer());
    const refused = beginning(content).match(/<error\b[^>]*>/i)?.[0];
    this.refuse(got.response, refused ? (parseXml(refused.replace(/\/?>$/, '/>')) ?? undefined) : undefined, 'download');
    return { content };
  }

  private async posts(params: Record<string, string>, limit = 100): Promise<NewznabPost[]> {
    const { categories, name } = this.options;
    const root = await this.ask({ t: 'search', ...params, cat: categories.join(','), extended: '1', limit: String(limit), offset: '0' });
    if (root.name !== 'rss') throw new NewznabError(`${name} answered, but not like a ${this.api} indexer. Check the address.`);
    return childrenOf(childrenOf(root, 'channel')[0], 'item').slice(0, MAX_POSTS).flatMap((item) => this.toPost(item));
  }

  private async ask(params: Record<string, string>): Promise<XmlNode> {
    const { name, apiKey } = this.options;
    const response = await this.fetch(`${this.baseUrl}/api?${new URLSearchParams({ ...params, o: 'xml', ...(apiKey ? { apikey: apiKey } : {}) })}`);
    const root = parseXml(await response.text());
    this.refuse(response, root?.name === 'error' ? root : undefined, 'search');
    if (!root) throw new NewznabError(`${name} answered, but not like a ${this.api} indexer. Check the address.`);
    return root;
  }

  /** Turns an error, sent as a status or as a small XML file, into words. */
  private refuse(response: Response, error: XmlNode | undefined, what: 'search' | 'download') {
    const { name } = this.options;
    if (response.ok && !error) return;
    const code = Number(error?.attrs.get('code') ?? 0);
    const reason = this.clean(error?.attrs.get('description') ?? '');
    const said = reason ? `: ${reason}` : '';
    if (response.status === 429 || code === 429 || code === 500 || code === 501 || /\blimit\b.*\b(reached|exceeded)\b/i.test(reason)) {
      const asked = retryAfter(response.headers.get('retry-after'));
      const usedUp = code !== 0 && code !== 429;
      throw new IndexerLimited(
        `${name} allows no more ${what === 'search' ? 'searches' : 'downloads'} for now${said}`,
        asked !== null ? { retryAfterMs: asked } : { startMs: usedUp ? USED_UP_MS : BUSY_MS },
      );
    }
    if (response.status === 401 || response.status === 403 || (code >= 100 && code < 200)) {
      throw new NewznabError(`${name} rejected the API key${said || '. Copy it again from your profile there.'}`);
    }
    if (error) throw new NewznabError(`${name} refused this ${what}${said}`);
    if (response.status >= 300 && response.status < 400) {
      throw new NewznabError(`${name} sends visitors to another address. Use that one, often the same with https:// or api. in front.`);
    }
    if (response.status === 404 && what === 'search') throw new NewznabError(`${name} has no ${this.api} API at that address`);
    throw new NewznabError(`${name} returned an error (HTTP ${response.status})`);
  }

  private async fetch(url: string): Promise<Response> {
    const { name, timeoutMs = this.defaultTimeoutMs } = this.options;
    try {
      return await fetchBuffered(url, { headers: { 'User-Agent': USER_AGENT }, timeoutMs, maxBytes: MAX_BYTES, redirect: 'manual' });
    } catch (error) {
      // Without the cause: it can hold the address, and so the key.
      if (error instanceof ResponseTooLarge) throw new NewznabError(`${name} sent more than Offbeat accepts`);
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new NewznabError(`${name} did not respond within ${Math.round(timeoutMs / 1000)} seconds`);
      }
      throw new NewznabError(`Could not connect to ${name}. Check the address, and that Offbeat can reach it.`);
    }
  }

  /** An indexer's own words, short, and without the key should it repeat it. */
  private clean(text: string): string {
    const { apiKey } = this.options;
    return (apiKey ? text.replaceAll(apiKey, '(key)') : text)
      .replace(/(?:https?:\/\/|magnet:)\S+/gi, '(address)')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  }

  protected toPost(item: XmlNode): NewznabPost[] {
    const title = textOf(item, 'title');
    if (!title) return [];
    const extra = attributesOf(item);
    const enclosure = childrenOf(item, 'enclosure')[0]?.attrs;
    const link = enclosure?.get('url') || textOf(item, 'link') || null;
    const size = Number(extra.get('size') || enclosure?.get('length') || 0);
    // The date on Usenet says how old it is; the item's own is when the indexer listed it.
    const dates = [extra.get('usenetdate'), textOf(item, 'pubdate')].map((d) => Date.parse(d ?? '')).filter((d) => !Number.isNaN(d));
    const postedAt = dates[0] ?? null;
    return [
      {
        guid: textOf(item, 'guid') || extra.get('guid') || title,
        title,
        sizeBytes: size > 0 ? size : null,
        postedAt,
        ageDays: postedAt === null ? null : Math.max(0, Math.floor((Date.now() - postedAt) / DAY_MS)),
        downloadUrl: link,
      },
    ];
  }
}

/** The extra facts of a post: `<newznab:attr name="" value="">`, or `torznab:attr`. */
export const attributesOf = (item: XmlNode): Map<string, string> =>
  new Map(childrenOf(item, 'attr').map((a) => [a.attrs.get('name')?.toLowerCase() ?? '', a.attrs.get('value') ?? '']));

const beginning = (content: Uint8Array) => Buffer.from(content.subarray(0, 4096)).toString('utf8');

/** Seconds, or a date. */
function retryAfter(header: string | null): number | null {
  if (!header) return null;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}
