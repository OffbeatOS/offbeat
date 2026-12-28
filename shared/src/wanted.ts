import type { ReleaseType } from './catalog.js';
import type { ReleaseQuality } from './finder.js';

/** Not all there, or all there in a quality Offbeat should still improve on. */
export type WantedKind = 'missing' | 'upgrade';

/**
 * What is going on with a wanted album: being looked for now, waiting for its turn after
 * somebody asked, downloading, or downloaded and waiting for a decision in Activity.
 */
export type WantedState = 'searching' | 'waiting' | 'downloading' | 'blocked';

export interface WantedAlbum {
  /** Release group MBID. */
  mbid: string;
  title: string;
  type: ReleaseType;
  releaseDate: string | null;
  coverUrl: string | null;
  artistMbid: string;
  artistName: string;
  kind: WantedKind;
  /** Tracks on disk and in total. The total is 0 until the track list is known. */
  trackFileCount: number;
  trackCount: number;
  /** The worst quality among its files; null without files. */
  quality: ReleaseQuality | null;
  /** The quality to reach before Offbeat stops looking; null when files are never replaced. */
  upgradeUntil: ReleaseQuality | null;
  /** ISO timestamp of the last search; null when there was none. */
  searchedAt: string | null;
  /** Why that search downloaded nothing. */
  searchNote: string | null;
  /** When Offbeat looks again by itself, at the earliest; null when it does not. */
  nextSearchAt: string | null;
  state: WantedState | null;
}

/** Albums somebody asked to have searched, taken one at a time so indexers are not flooded. */
export interface SearchBacklog {
  waiting: number;
  /** About when the last one is searched, as an ISO timestamp. */
  finishesAt: string | null;
}

/** `GET /wanted?kind=&q=&sort=&offset=&limit=` */
export interface WantedResponse {
  /** One page of what matches. */
  albums: WantedAlbum[];
  /** Everything that matches. */
  total: number;
  counts: Record<WantedKind, number>;
  /** Whether there is anything to search with and download with. */
  connected: boolean;
  /** Whether Offbeat searches by itself (Settings, Library). */
  automatic: boolean;
  backlog: SearchBacklog;
  /** About when everything that matches would have been searched, if asked for now. */
  allFinishesAt: string | null;
}

export type WantedSort = 'released' | 'artist' | 'searched';

/** `POST /wanted/search`: these albums, or everything of a kind that matches `q`. Answers with SearchBacklog. */
export type WantedSearchRequest = { mbids: string[] } | { kind: WantedKind; q?: string };
// `DELETE /wanted/search` forgets the albums still waiting. Answers with SearchBacklog.

/** `POST /wanted/unmonitor`: stop looking for these albums. */
export interface WantedUnmonitorRequest {
  mbids: string[];
}
