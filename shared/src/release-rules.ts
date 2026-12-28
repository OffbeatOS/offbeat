import type { FoundRelease } from './finder.js';

export type ReleaseProtocol = FoundRelease['protocol'];

/** How Offbeat chooses among releases by itself, beyond their quality. Choosing one by hand is never limited. */
export interface ReleaseOptions {
  /** Which goes first among releases of the same quality, when there is a client for both. */
  preferred: ReleaseProtocol;
  /** How long a new release of the other kind waits for one of the preferred kind. 0 takes it at once. */
  delayHours: number;
  /** Torrents with fewer are not picked, nor ones whose indexer does not say. At least 1. */
  minSeeders: number;
}

/** `GET /settings/release-rules`, and the answer to a change. */
export interface ReleaseRulesView extends ReleaseOptions {
  /** What there is a download client for right now. */
  downloadable: ReleaseProtocol[];
}

/** `PUT /settings/release-rules`. What is left out stays as it is. */
export type ReleaseRulesRequest = Partial<ReleaseOptions>;
