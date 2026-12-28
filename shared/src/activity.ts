import type { ReleaseStatus } from './catalog.js';

/**
 * Where an item stands, in plain terms.
 * - `adding`: Offbeat is still adding it to the library
 * - `searching`: Offbeat is searching the indexers for it
 * - `queued`, `downloading`, `importing`: in the download client, or being imported
 * - `processing`: downloaded, and being checked and unpacked by the download client
 * - `paused`: paused in the download client
 * - `import-blocked`: downloaded, but not imported: `reason` says why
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
  /** The details behind `reason`, deduplicated. */
  messages: string[];
  /** "requested by <user>" for adds made through Offbeat, or how Offbeat found it otherwise. */
  source: string;
  canRetry: boolean;
  canCancel: boolean;
  /** Blocked, but an admin may import it anyway (`POST /activity/:id/import`). */
  canImport: boolean;
}

export interface CompletedItem {
  id: string;
  albumMbid: string | null;
  albumTitle: string;
  artistMbid: string | null;
  artistName: string;
  coverUrl: string | null;
  /** ISO timestamp of the import. */
  date: string;
  source: string;
}

/** Sent over `GET /events` as the `activity` event, and returned by `GET /activity`. */
export interface ActivitySnapshot {
  attention: ActivityItem[];
  inProgress: ActivityItem[];
  completed: CompletedItem[];
  /** ISO timestamp of the last successful poll. */
  updatedAt: string | null;
  /** Set when the download client could not be reached on the last poll. */
  error: string | null;
}

/** Sent over `GET /events` as the `add-result` event when a background album add finishes. */
export interface AddResult {
  albumMbid: string;
  ok: boolean;
  /** The album's status after a successful add. */
  status: ReleaseStatus | null;
  error: string | null;
}
