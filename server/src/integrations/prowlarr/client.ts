import { z } from 'zod';
import { IndexerError } from '../../indexers/source.js';
import { ResponseTooLarge, fetchBuffered } from '../http.js';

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

  /** Fetches a release's NZB file through Prowlarr. */
  async nzb(release: { downloadUrl?: string | null }): Promise<Uint8Array<ArrayBuffer>> {
    let link: URL;
    try {
      link = new URL(release.downloadUrl ?? '');
    } catch {
      throw new ProwlarrError('Prowlarr gave no download for this release');
    }
    // Prowlarr builds this address from how it was asked, which behind a proxy can be one Offbeat
    // cannot reach. The saved address is known to work, so only the path is taken from it.
    const url = `${new URL(this.baseUrl).origin}${link.pathname}${link.search}`;
    let response: Response;
    try {
      response = await fetchBuffered(url, { timeoutMs: this.options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS, maxBytes: MAX_BYTES });
    } catch {
      // Without the cause: it can hold the address, and so the key.
      throw new ProwlarrError('Could not fetch this release from its indexer through Prowlarr. Try again, or choose another.');
    }
    const body = new Uint8Array(await response.arrayBuffer());
    const start = Buffer.from(body.subarray(0, 4096)).toString('utf8');
    // Indexers report trouble, such as a used up daily limit, as a small XML file.
    const reason = start.match(/<error\b[^>]*\bdescription="([^"]{1,200})"/i)?.[1];
    if (reason) throw new ProwlarrError(`The indexer refused this download: ${reason}`);
    if (!response.ok) throw new ProwlarrError(`The indexer did not hand over this release (HTTP ${response.status})`);
    if (!/<nzb\b/i.test(start)) throw new ProwlarrError('The indexer did not send an NZB file for this release. Choose another.');
    return body;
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
