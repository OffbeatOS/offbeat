import type { ReleaseStatus } from './catalog.js';

/**
 * Where an item stands, in plain terms.
 * - `adding`: being added to the library
 * - `searching`: being looked for on the indexers, or waiting its turn
 * - `queued`, `downloading`, `importing`: in the download client, or being imported
 * - `processing`: downloaded, and being checked and unpacked by the download client
 * - `paused`: paused in the download client
 * - `stalled`: a torrent nobody is sharing right now, or one the client stopped because of an error
 * - `import-blocked`: downloaded, but Offbeat would not import it by itself
 * - `failed`: the download failed, or Offbeat could not add it
 */
export type ActivityState =
  | 'adding'
  | 'searching'
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'importing'
  | 'paused'
  | 'stalled'
  | 'import-blocked'
  | 'failed';

export interface ActivityItem {
  /** Stable key: `download:<id>`, `search:<album id>`, or `add:<release group mbid>`. */
  id: string;
  state: ActivityState;
  /** Release group MBID, when the item maps to a known album. */
  albumMbid: string | null;
  albumTitle: string;
  artistMbid: string | null;
  artistName: string;
  coverUrl: string | null;
  /** 0 to 1 while downloading, else null. */
  progress: number | null;
  /** Short status detail, for example "64%, about 3 min left". */
  detail: string;
  /** Why it needs attention, in plain words. */
  reason: string | null;
  /** The details behind `reason`, one per problem. */
  messages: string[];
  /** "requested by <user>" when someone asked for it, "Found by Offbeat" otherwise. */
  source: string;
  canRetry: boolean;
  canCancel: boolean;
  /** Whether an admin can import it anyway (`POST /activity/:id/import`). */
  canImport: boolean;
  /** Set when its downloaded files are still there, and can go along when it is dismissed. */
  canDeleteFiles?: boolean;
}

/**
 * How something ended.
 * - `imported`, `upgraded`: its files are in the library
 * - `not-found`: a search downloaded nothing
 * - `failed`: the download failed
 * - `cancelled`: somebody stopped or dismissed it, or it was removed in the download client
 */
export type HistoryEvent = 'imported' | 'upgraded' | 'not-found' | 'failed' | 'cancelled';

/** Something that happened, and stays listed. */
export interface HistoryItem {
  id: string;
  event: HistoryEvent;
  /** More about it in plain words, such as why a search downloaded nothing. */
  detail: string | null;
  albumMbid: string | null;
  albumTitle: string;
  artistMbid: string | null;
  artistName: string;
  coverUrl: string | null;
  /** ISO timestamp. */
  date: string;
  source: string;
}

/** Sent over `GET /events` as the `activity` event, and returned by `GET /activity`. */
export interface ActivitySnapshot {
  attention: ActivityItem[];
  inProgress: ActivityItem[];
  /** The latest of what happened, newest first. `GET /activity/history` has more. */
  history: HistoryItem[];
  /** ISO timestamp of the last successful poll. */
  updatedAt: string | null;
  /** Set when the indexers or the download client could not be reached last time. */
  error: string | null;
}

/** `GET /activity/history`, newest first. */
export interface ActivityHistory {
  items: HistoryItem[];
  /** Whether there is more than was asked for. */
  more: boolean;
}

/** Sent over `GET /events` as the `add-result` event when a background album add finishes. */
export interface AddResult {
  albumMbid: string;
  ok: boolean;
  /** The album's status after a successful add. */
  status: ReleaseStatus | null;
  error: string | null;
}
