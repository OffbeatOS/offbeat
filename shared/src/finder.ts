/** `GET /settings/prowlarr`. The key itself never leaves the server; only its last four characters. */
export interface ProwlarrSettingsView {
  configured: boolean;
  url: string | null;
  keyEnding: string | null;
}

/** `PUT /settings/prowlarr`. Checked with Prowlarr before it is saved. */
export interface ProwlarrSettingsRequest {
  url: string;
  /** Leave out to keep the saved key (only when the address stays the same). */
  apiKey?: string;
}

/** `PUT /settings/prowlarr` answers with what was saved and the indexers that can be searched. */
export interface ProwlarrSaved {
  settings: ProwlarrSettingsView;
  indexers: string[];
}

export type ReleaseQuality = 'lossless-hires' | 'lossless' | 'mp3-320' | 'mp3-v0' | 'lossy' | 'unknown';

/** What the rules in Settings, Releases make of a release. */
export interface ReleaseScore {
  /** The points of every rule that fits, together. */
  total: number;
  /** A rule says never, or the total is below the lowest score. Offbeat does not pick it by itself. */
  refused: 'never' | 'too low' | null;
  /** The rules that fit. Null points mean never. */
  rules: { name: string; score: number | null }[];
}

/** One download an indexer offers, judged against the album being looked for. */
export interface FoundRelease {
  /** Opaque and stable for the same download; addresses are never sent, since they can hold keys. */
  id: string;
  title: string;
  indexer: string;
  protocol: 'usenet' | 'torrent';
  sizeBytes: number | null;
  ageDays: number | null;
  /** When it was posted, when that is known. */
  postedAt?: string | null;
  /** Null for Usenet. */
  seeders: number | null;
  quality: ReleaseQuality;
  /** 0 to 100: how sure Offbeat is that this is the album. */
  confidence: number;
  accepted: boolean;
  /** In plain words: why it was rejected, or what counted against it. */
  reasons: string[];
  /** Left out while there are no rules. */
  score?: ReleaseScore;
}

/** `GET /albums/:mbid/releases` */
export interface AlbumReleases {
  /** What was searched for, in order. */
  queries: string[];
  /** Whether a download client is connected, so a release can be downloaded from here. */
  canDownload: boolean;
  /** What there is a client for: with only a Usenet one, torrents are shown but not offered. */
  downloadable: FoundRelease['protocol'][];
  /** Best first; rejected ones last. */
  releases: FoundRelease[];
  /** Indexers that could not be searched, each as a sentence. Left out when all of them answered. */
  problems?: string[];
}
