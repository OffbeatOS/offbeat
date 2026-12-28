import type { FoundRelease } from './finder.js';

export type ReleaseProtocol = FoundRelease['protocol'];

/** Points for releases that fit, or never. Every condition that is set must fit, and at least one is. */
export interface ReleaseRule {
  name: string;
  /**
   * Words in the release's name. Commas separate choices, of which one is enough. The words of a
   * choice must follow each other, whatever their case, accents, and punctuation. A * stands for
   * any letters and digits. Empty for any name.
   */
  words: string;
  /** Null for any. */
  indexer: string | null;
  protocol: ReleaseProtocol | null;
  /** In MB (1024 KB). A release of unknown size fits no rule that asks for one. */
  minMb: number | null;
  maxMb: number | null;
  /** Null for never: Offbeat does not pick it by itself. */
  score: number | null;
}

/** How Offbeat chooses among releases by itself, beyond their quality. Choosing one by hand is never limited. */
export interface ReleaseOptions {
  /** Which goes first among releases of the same quality and score, when there is a client for both. */
  preferred: ReleaseProtocol;
  /** How long a new release of the other kind waits for one of the preferred kind. 0 takes it at once. */
  delayHours: number;
  /** Torrents with fewer are not picked, nor ones whose indexer does not say. At least 1. */
  minSeeders: number;
  rules: ReleaseRule[];
  /** Releases that score less are not picked. Null for no limit. */
  minScore: number | null;
}

/** `GET /settings/release-rules`, and the answer to a change. */
export interface ReleaseRulesView extends ReleaseOptions {
  /** What there is a download client for right now. */
  downloadable: ReleaseProtocol[];
  /** Indexers added in Offbeat, to suggest. Ones behind Prowlarr can be named too. */
  indexers: string[];
}

/** `PUT /settings/release-rules`. What is left out stays as it is. */
export type ReleaseRulesRequest = Partial<ReleaseOptions>;
