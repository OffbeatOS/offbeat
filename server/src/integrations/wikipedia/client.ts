import Bottleneck from 'bottleneck';
import { z } from 'zod';
import { USER_AGENT } from '../../version.js';
import { fetchBuffered } from '../http.js';

export const WIKIPEDIA_URL = 'https://en.wikipedia.org/w/api.php';
export const WIKIDATA_URL = 'https://www.wikidata.org/w/api.php';
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
/** Wikimedia asks for requests one after another rather than at once. */
const limiter = new Bottleneck({ maxConcurrent: 1, minTime: 200 });

export class WikipediaError extends Error {}

const entitiesSchema = z.object({
  entities: z.record(z.string(), z.object({ sitelinks: z.record(z.string(), z.object({ title: z.string() })).nullish() })),
});
const extractSchema = z.object({
  query: z.object({
    pages: z.array(z.object({ title: z.string().nullish(), extract: z.string().nullish(), pageprops: z.record(z.string(), z.unknown()).nullish() })),
  }),
});

/** Wikipedia's text is CC BY-SA, so whoever shows it has to say where it is from: the two go together. */
export interface WikipediaArticle {
  text: string;
  url: string;
}

/** English Wikipedia's public API (no key), for artist biographies. */
export class WikipediaClient {
  constructor(
    private readonly url = WIKIPEDIA_URL,
    private readonly wikidataUrl = WIKIDATA_URL,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  /** The introduction of the article an artist's MusicBrainz links lead to, or null when there is none. */
  async biography(links: { type: string; url: string }[]): Promise<WikipediaArticle | null> {
    const title = articleTitle(links) ?? (await this.titleFromWikidata(links));
    if (!title) return null;
    const { query } = await this.get(
      this.url,
      { action: 'query', prop: 'extracts|pageprops', ppprop: 'disambiguation', exintro: '1', explaintext: '1', redirects: '1', titles: title },
      extractSchema,
    );
    const page = query.pages[0];
    // A list of things sharing the name says nothing about the artist.
    if (!page || (page.pageprops && 'disambiguation' in page.pageprops)) return null;
    const text = page.extract?.trim();
    // The title it answers with is the one after redirects.
    return text ? { text, url: `https://en.wikipedia.org/wiki/${encodeURIComponent((page.title ?? title).replaceAll(' ', '_'))}` } : null;
  }

  private async titleFromWikidata(links: { type: string; url: string }[]): Promise<string | null> {
    const id = links.find((l) => l.type === 'wikidata')?.url.match(/\/(Q\d+)$/)?.[1];
    if (!id) return null;
    const { entities } = await this.get(this.wikidataUrl, { action: 'wbgetentities', ids: id, props: 'sitelinks', sitefilter: 'enwiki' }, entitiesSchema);
    // Keyed by another id when the item was merged, so take the one there is.
    return Object.values(entities)[0]?.sitelinks?.['enwiki']?.title ?? null;
  }

  private async get<T extends z.ZodType>(base: string, params: Record<string, string>, schema: T): Promise<z.infer<T>> {
    const query = new URLSearchParams({ ...params, format: 'json', formatversion: '2' });
    const response = await limiter.schedule(() =>
      fetchBuffered(`${base}?${query}`, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, timeoutMs: this.timeoutMs, maxBytes: MAX_BYTES }),
    );
    if (!response.ok) throw new WikipediaError(`Wikipedia returned HTTP ${response.status}`);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new WikipediaError('Wikipedia answered in an unexpected format');
    return parsed.data;
  }
}

/** The article an English Wikipedia link names. */
function articleTitle(links: { type: string; url: string }[]): string | null {
  const encoded = links.find((l) => l.type === 'wikipedia')?.url.match(/^https?:\/\/en\.wikipedia\.org\/wiki\/([^?#]+)/)?.[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded).replaceAll('_', ' ');
  } catch {
    return null;
  }
}
