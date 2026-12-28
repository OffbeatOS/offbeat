import type { ReleaseStatus } from './catalog.js';

/**
 * Where an item stands, in plain terms. Lidarr's own status fields are mapped
 * onto these on the server.
 * - `adding`: Offbeat is still adding it to Lidarr
 * - `searching`: Lidarr is searching indexers for it
 * - `queued`, `downloading`, `importing`: in the download client, or being imported
 * - `processing`: downloaded, and being checked and unpacked by the download client
 * - `paused`: paused in the download client
 * - `import-blocked`: downloaded, but Lidarr would not import it (usually fixed in Lidarr)
 * - `import-stuck`: Lidarr has said "importing" for over an hour without importing it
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
  | 'import-stuck'
  | 'failed';

export interface ActivityItem {
  /** Stable key: `queue:<lidarr queue id>`, `search:<album id>`, `add:<release group mbid>`, or `download:<id>` for one Offbeat started. */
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
  /** Lidarr's own messages behind `reason`, deduplicated. */
  messages: string[];
  /** "requested by <user>" for adds made through Offbeat, "Added in Lidarr" otherwise. */
  source: string;
  canRetry: boolean;
  canCancel: boolean;
  /** Where to fix it in Lidarr (its queue, where Manual Import is, or the album's page for a manual search). */
  lidarrLink: string | null;
}

export interface CompletedItem {
  id: string;
  /** `downloaded`: finished in the download client, but not in the library (yet). */
  outcome: 'imported' | 'downloaded';
  albumMbid: string | null;
  albumTitle: string;
  artistMbid: string | null;
  artistName: string;
  coverUrl: string | null;
  /** ISO timestamp of the import, or of the download finishing. */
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
  /** Set when Lidarr or the download client could not be reached on the last poll. */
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
