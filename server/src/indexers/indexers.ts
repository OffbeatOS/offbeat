import Bottleneck from 'bottleneck';
import type { FastifyBaseLogger } from 'fastify';
import type { ReleaseFile } from '../downloads/release-file.js';
import { NewznabClient, type NewznabPost } from '../integrations/newznab/client.js';
import { PROWLARR, ProwlarrSource } from '../integrations/prowlarr/source.js';
import { prowlarrClientFor } from '../integrations/prowlarr/settings.js';
import { TorznabClient } from '../integrations/torznab/client.js';
import type { SettingsStore } from '../settings/store.js';
import { type Scope, SourceState } from './backoff.js';
import { type StoredIndexer, loadIndexers, sourceKey } from './settings.js';
import { IndexerError, type IndexerPost, type IndexerSource } from './source.js';

export interface IndexersOptions {
  timeoutMs?: number;
  /** Shortest time between two requests to one indexer. */
  minTimeMs?: number;
}

/** What one source came back with. */
export type Answer = { source: IndexerSource; posts: IndexerPost[] } | { source: IndexerSource; error: IndexerError };

const MAX_POSTS = 2000;
const MAX_TITLE = 300;
const MAX_GUID = 2000;

/** Names are compared with care, which takes long for very long ones, so what a stranger sends is kept to a sensible size. */
const sane = (posts: IndexerPost[]): IndexerPost[] =>
  posts
    .slice(0, MAX_POSTS)
    .filter((post) => post.guid.length <= MAX_GUID)
    .map((post) => (post.title.length > MAX_TITLE ? { ...post, title: post.title.slice(0, MAX_TITLE) } : post));

/** Everywhere Offbeat looks for music: Prowlarr and the indexers added here, asked side by side. */
export class Indexers {
  readonly state: SourceState;
  private readonly limiters = new Map<string, Bottleneck>();

  constructor(
    private readonly settings: SettingsStore,
    private readonly log: FastifyBaseLogger,
    private readonly options: IndexersOptions = {},
  ) {
    this.state = new SourceState(settings);
  }

  /** Whether there is anywhere to search. */
  connected(): boolean {
    return this.sources().length > 0;
  }

  /** The ones that are on, first choice first. */
  sources(): IndexerSource[] {
    const { timeoutMs } = this.options;
    const own = loadIndexers(this.settings)
      .filter((i) => i.enabled)
      .map((i) => sourceFor(i, timeoutMs));
    const prowlarr = prowlarrClientFor(this.settings, timeoutMs);
    return [...own, ...(prowlarr ? [new ProwlarrSource(prowlarr)] : [])].sort((a, b) => a.priority - b.priority);
  }

  /**
   * Asks every source except the ones in `without`. One that failed lately is left out while
   * another can answer; one that asked for a pause always is.
   */
  search(query: string, without: ReadonlySet<string> = new Set()): Promise<Answer[]> {
    const sources = this.sources();
    const fine = sources.some((s) => !this.state.paused(s.key, 'search'));
    return Promise.all(sources.filter((s) => !without.has(s.key)).map((s) => this.answer(s, (source) => source.search(query), !fine)));
  }

  /** The newest posts of every source that is not paused, one request each. */
  latest(): Promise<Answer[]> {
    return Promise.all(this.sources().map((s) => this.answer(s, (source) => source.latest(), false)));
  }

  /** The file of a post, or null when its indexer is no longer connected. */
  async file(post: IndexerPost): Promise<ReleaseFile | null> {
    const source = this.sources().find((s) => s.key === post.source);
    return source ? this.ask(source, 'download', () => source.file(post)) : null;
  }

  /** Runs a request within an indexer's pace; also for checking one that is not saved yet. */
  paced<T>(key: string, run: () => Promise<T>): Promise<T> {
    let limiter = this.limiters.get(key);
    if (!limiter) {
      // Prowlarr can take a minute for one search, and paces its indexers itself.
      limiter = new Bottleneck({ maxConcurrent: key === PROWLARR ? 3 : 1, minTime: this.options.minTimeMs ?? 1000 });
      this.limiters.set(key, limiter);
    }
    return limiter.schedule(run);
  }

  private async answer(source: IndexerSource, run: (source: IndexerSource) => Promise<IndexerPost[]>, evenIfFailing: boolean): Promise<Answer> {
    try {
      return { source, posts: sane(await this.ask(source, 'search', () => run(source), evenIfFailing)) };
    } catch (error) {
      if (!(error instanceof IndexerError)) throw error;
      return { source, error };
    }
  }

  private async ask<T>(source: IndexerSource, scope: Scope, run: () => Promise<T>, evenIfFailing = false): Promise<T> {
    return this.paced(source.key, async () => {
      const pause = this.state.paused(source.key, scope);
      if (pause && (pause.limit || !evenIfFailing)) throw new IndexerPaused(pause.reason);
      try {
        const result = await run();
        this.state.succeeded(source.key, scope);
        return result;
      } catch (error) {
        if (error instanceof IndexerError) {
          this.state.failed(source.key, scope, error);
          this.log.warn({ source: source.name, reason: error.message }, scope === 'search' ? 'An indexer could not be searched' : 'An indexer did not hand over a file');
        }
        throw error;
      }
    });
  }
}

/** Not asked at all, since it failed or refused lately. */
export class IndexerPaused extends IndexerError {}

/** A client that speaks the indexer's API. */
export const indexerClient = (indexer: Omit<StoredIndexer, 'id'>, timeoutMs?: number): NewznabClient =>
  indexer.kind === 'torznab' ? new TorznabClient({ ...indexer, timeoutMs }) : new NewznabClient({ ...indexer, timeoutMs });

function sourceFor(indexer: StoredIndexer, timeoutMs?: number): IndexerSource {
  const client = indexerClient(indexer, timeoutMs);
  const key = sourceKey(indexer.id);
  const posts = (found: NewznabPost[]): IndexerPost[] =>
    found.map((post) => ({
      seeders: null,
      ...post,
      source: key,
      indexerKey: key,
      indexer: indexer.name,
      priority: indexer.priority,
      protocol: indexer.kind === 'torznab' ? 'torrent' : 'usenet',
    }));
  return {
    key,
    name: indexer.name,
    priority: indexer.priority,
    search: async (query) => posts(await client.search(query)),
    latest: async () => posts(await client.latest()),
    file: (post) => client.file(post),
  };
}
