import type { ReleaseSummary } from './catalog.js';

/** A release of a monitored artist. */
export interface CalendarRelease extends ReleaseSummary {
  /** YYYY-MM-DD, or YYYY-MM or YYYY while no more is known. */
  releaseDate: string;
  monitored: boolean;
  /** Whether it is out: its date, or the start of its month or year, has come. */
  out: boolean;
}

/** `GET /calendar` */
export interface CalendarResponse {
  /** Soonest first. */
  upcoming: CalendarRelease[];
  /** The last months, newest first. */
  recent: CalendarRelease[];
}

/**
 * `GET /calendar/feed`, `POST /calendar/feed` (a new address; the old one stops working), and
 * `DELETE /calendar/feed` (none anymore). Each user has an address of their own.
 */
export interface CalendarFeed {
  /** Relative to `<base href>`. It works without signing in, so it is a secret. Null while there is none. */
  path: string | null;
}
