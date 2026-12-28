import type { ReleaseFile } from '../downloads/release-file.js';

/** Searching or fetching from an indexer (or Prowlarr) failed. The message is for the person using Offbeat, and never holds an address or key. */
export class IndexerError extends Error {}

/** The indexer asked for fewer requests, or the account's limit is used up. */
export class IndexerLimited extends IndexerError {
  constructor(
    message: string,
    /** How long to wait: what the indexer asked for, or a guess that grows when it is refused again. */
    readonly wait: { retryAfterMs: number } | { startMs: number },
  ) {
    super(message);
  }
}

/** One post an indexer offers, from a search or its newest posts. */
export interface IndexerPost {
  /** The IndexerSource that found it, and hands over the file. */
  source: string;
  /** Tells apart the indexers behind one source (Prowlarr has several). */
  indexerKey: string;
  /** The indexer's name. */
  indexer: string;
  /** Lower goes first when several have the same post. */
  priority: number;
  guid: string;
  title: string;
  protocol: 'usenet' | 'torrent';
  sizeBytes: number | null;
  /** When it was posted, in milliseconds. */
  postedAt: number | null;
  ageDays: number | null;
  seeders: number | null;
  /** Can hold the user's key: never log it or send it to the browser. */
  downloadUrl: string | null;
  /** Torrents: a magnet link, or an address that leads to one. As private as `downloadUrl`. */
  magnetUrl?: string | null;
  /** Torrents: what the torrent is known by everywhere, in lower case. */
  infoHash?: string | null;
}

/** Somewhere to look for music: Prowlarr, or an indexer added in Offbeat, for Usenet or torrents. */
export interface IndexerSource {
  readonly key: string;
  readonly name: string;
  readonly priority: number;
  search(query: string): Promise<IndexerPost[]>;
  /** Its newest music posts, in one request. */
  latest(): Promise<IndexerPost[]>;
  /** What a download client needs to get this post. */
  file(post: IndexerPost): Promise<ReleaseFile>;
}

/** Offbeat's own indexers can go before or after Prowlarr, which sits at the default. */
export const DEFAULT_PRIORITY = 25;
