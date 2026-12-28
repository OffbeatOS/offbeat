import { z } from 'zod';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { IndexerError, type IndexerPost } from '../../indexers/source.js';
import { follow, torrentFile } from '../../indexers/torrent-file.js';
import { ResponseTooLarge, fetchBuffered, theirWords } from '../http.js';

/** A Prowlarr call that failed, with a message written for the person configuring it. */
export class ProwlarrError extends IndexerError {}

const DEFAULT_TIMEOUT_MS = 8000;
/** A search waits for every indexer, and a slow one can take most of a minute. */
const SEARCH_TIMEOUT_MS = 60_000;
/** An indexer can take a while to hand over a file. */
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_BYTES = 20 * 1024 * 1024;
/** Newznab's Audio category, which includes MP3 and Lossless. */
const AUDIO = 3000;

const NO_DOWNLOAD = 'Prowlarr gave no download for this release';
const beginning = (content: Uint8Array) => Buffer.from(content.subarray(0, 4096)).toString('utf8');

const statusSchema = z.object({ appName: z.string(), version: z.string() });
const indexerSchema = z.object({ id: z.number(), name: z.string(), enable: z.boolean() });
const releaseSchema = z.object({
  guid: z.string(),
  title: z.string(),
  indexer: z.string().nullish(),
  indexerId: z.number(),
  protocol: z.string(),
  size: z.number().nullish(),
  age: z.number().nullish(),
  publishDate: z.string().nullish(),
  seeders: z.number().nullish(),
  /** Goes through Prowlarr, and holds its API key: never log it or send it to the browser. */
  downloadUrl: z.string().nullish(),
  /** A magnet link, or an address in Prowlarr that leads to one. */
  magnetUrl: z.string().nullish(),
  infoHash: z.string().nullish(),
});
export type ProwlarrRelease = z.infer<typeof releaseSchema>;

export interface ProwlarrClientOptions {
  url: string;
  apiKey: string;
  timeoutMs?: number;
}

/** `http(s)://host[:port][/base]`, from whatever was pasted. */
export function normalizeProwlarrUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProwlarrError('Enter a full address, for example http://prowlarr:9696');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProwlarrError('The address must start with http:// or https://');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/api(\/v1)?$/i, '')}`;
}

/** Prowlarr: one search across every indexer the user has set up there. */
export class ProwlarrClient {
  readonly baseUrl: string;

  constructor(private readonly options: ProwlarrClientOptions) {
    this.baseUrl = normalizeProwlarrUrl(options.url);
  }

  /** Checks the address and key, and answers with the names of the enabled indexers. */
  async check(): Promise<string[]> {
    const status = await this.get('system/status', statusSchema);
    if (status.appName.toLowerCase() !== 'prowlarr') throw new ProwlarrError(`That address is ${status.appName}, not Prowlarr`);
    return (await this.get('indexer', z.array(indexerSchema)))
      .filter((i) => i.enable)
      .map((i) => i.name)
      .sort((a, b) => a.localeCompare(b));
  }

  /** Audio releases matching some words, from every enabled indexer. */
  searchAudio(query: string): Promise<ProwlarrRelease[]> {
    const params = new URLSearchParams({ query, type: 'search', categories: String(AUDIO), limit: '100', offset: '0' });
    return this.get(`search?${params}`, z.array(releaseSchema), this.options.timeoutMs ?? SEARCH_TIMEOUT_MS);
  }

  /** Fetches a release's NZB file or torrent through Prowlarr. */
  async file(release: Pick<IndexerPost, 'protocol' | 'downloadUrl' | 'magnetUrl'>): Promise<ReleaseFile> {
    if (release.protocol === 'torrent') {
      return torrentFile(
        release,
        (address) => this.download(address),
        (why) => new ProwlarrError(why === 'none' ? NO_DOWNLOAD : 'The indexer did not send a torrent for this release. Choose another.'),
      );
    }
    const got = await this.download(release.downloadUrl ?? '');
    if (!('content' in got) || !/<nzb\b/i.test(beginning(got.content))) throw new ProwlarrError('The indexer did not send an NZB file for this release. Choose another.');
    return { kind: 'nzb', content: got.content };
  }

  private async download(address: string): Promise<{ content: Uint8Array<ArrayBuffer> } | { magnet: string }> {
    if (/^magnet:/i.test(address)) return { magnet: address };
    if (!URL.canParse(address)) throw new ProwlarrError(NO_DOWNLOAD);
    const link = new URL(address);
    const { origin } = new URL(this.baseUrl);
    // Prowlarr builds this address from how it was asked, which behind a proxy can be one Offbeat
    // cannot reach. The saved address is known to work, so only the path is taken from it.
    const got = await follow(
      `${origin}${link.pathname}${link.search}`,
      origin,
      (url) =>
        fetchBuffered(url, { timeoutMs: this.options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS, maxBytes: MAX_BYTES, redirect: 'manual' }).catch(() => {
          // Without the cause: it can hold the address, and so the key.
          throw new ProwlarrError('Could not fetch this release from its indexer through Prowlarr. Try again, or choose another.');
        }),
      () => new ProwlarrError('Prowlarr sent this download on to an address Offbeat cannot use. Choose another.'),
    );
    if ('magnet' in got) return got;
    const { response } = got;
    const content = new Uint8Array(await response.arrayBuffer());
    // Indexers report trouble, such as a used up daily limit, as a small XML file.
    const reason = beginning(content).match(/<error\b[^>]*\bdescription="([^"]{1,200})"/i)?.[1];
    if (reason) throw new ProwlarrError(`The indexer refused this download: ${theirWords(reason, this.options.apiKey)}`);
    if (!response.ok) throw new ProwlarrError(`The indexer did not hand over this release (HTTP ${response.status})`);
    return { content };
  }

  private async get<T extends z.ZodType>(path: string, schema: T, timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS): Promise<z.infer<T>> {
    let response: Response;
    try {
      response = await fetchBuffered(`${this.baseUrl}/api/v1/${path}`, {
        headers: { 'X-Api-Key': this.options.apiKey, Accept: 'application/json' },
        timeoutMs,
        maxBytes: MAX_BYTES,
        // Never carry the key to wherever a redirect points.
        redirect: 'manual',
      });
    } catch (error) {
      const where = new URL(this.baseUrl).host;
      if (error instanceof ResponseTooLarge) throw new ProwlarrError('Prowlarr sent more than Offbeat accepts');
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new ProwlarrError(`Prowlarr did not respond within ${Math.round(timeoutMs / 1000)} seconds at ${where}`);
      }
      throw new ProwlarrError(`Could not connect to Prowlarr at ${where}. Check the address, and that Offbeat can reach it.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProwlarrError('Prowlarr rejected the API key. Copy it again from Settings, General in Prowlarr.');
    }
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
      throw new ProwlarrError('No Prowlarr API at that address. If Prowlarr uses a URL base, include it.');
    }
    if (!response.ok) throw new ProwlarrError(`Prowlarr returned an error (HTTP ${response.status}). Check its logs.`);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ProwlarrError("That address answered, but not like Prowlarr's API. Check the port and any URL base.");
    return parsed.data;
  }
}
