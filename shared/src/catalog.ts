import type { MonitorChoice } from './music.js';

/**
 * Where a release stands in the library. Drives the status chip everywhere:
 * - `available`: not in the library, or there but unmonitored with no files (Add)
 * - `requested`: monitored, no files yet
 * - `partial`: some tracks on disk
 * - `in-library`: every track on disk
 */
export type ReleaseStatus =
  | { kind: 'available' }
  /** Offbeat is adding it in the background. */
  | { kind: 'adding' }
  | { kind: 'requested' }
  | { kind: 'partial'; missingTracks: number }
  | { kind: 'in-library' };

export type ReleaseType = 'Album' | 'EP' | 'Compilation' | 'Single' | 'Other';

export interface ReleaseSummary {
  /** MusicBrainz release group id. */
  mbid: string;
  title: string;
  type: ReleaseType;
  year: number | null;
  /** Proxied cover URL, or null. */
  coverUrl: string | null;
  artistMbid: string;
  artistName: string;
  status: ReleaseStatus;
}

export interface ArtistSummary {
  mbid: string;
  name: string;
  disambiguation: string | null;
  genres: string[];
  /** Proxied image URL, or null. */
  imageUrl: string | null;
  inLibrary: boolean;
}

export type SearchTop =
  | { kind: 'artist'; artist: ArtistSummary; albumsInLibrary: number | null; albumCount: number | null }
  | { kind: 'album'; album: ReleaseSummary };

/** `GET /search?q=` */
export interface SearchResponse {
  query: string;
  top: SearchTop | null;
  /** The top artist's albums, or albums matching the query when the top result is an album. */
  albums: ReleaseSummary[];
  artists: ArtistSummary[];
  /** With `quick=true`: only the artists so far, the rest is on its way. */
  partial?: boolean;
}

/** Where a text comes from, to be shown with it. */
export interface TextSource {
  name: string;
  /** The page it is from, or null when that is not known. */
  url: string | null;
  licence: string;
  licenceUrl: string;
}

/** `GET /artists/:mbid`, also returned by adds and monitoring changes. */
export interface ArtistDetail extends ArtistSummary {
  overview: string | null;
  /** Null without an overview. */
  overviewSource: TextSource | null;
  /** Wide artwork for the page header, proxied, or null. */
  bannerUrl: string | null;
  /** Null when the artist is not in the library. */
  monitored: boolean | null;
  /** Their quality profile; null when they use the qualities in Settings, Library, or are not in the library. */
  profileId: number | null;
  releases: ReleaseSummary[];
  /** With `quick=true`: no releases, banner, or biography yet. */
  partial?: boolean;
}

export interface Track {
  position: string;
  title: string;
  durationMs: number | null;
  /** Null when the album is not in the library. */
  hasFile: boolean | null;
  /** The file for this track, streamed from `/stream/:trackFileId`; null when there is none. */
  trackFileId: number | null;
  /**
   * The file's media type (for example audio/flac, or audio/mp4; codecs="alac"), so the
   * browser can tell whether it plays it directly or needs it transcoded. Null without a file.
   */
  mimeType: string | null;
}

/** `GET /albums/:mbid` */
export interface AlbumDetail extends ReleaseSummary {
  artistInLibrary: boolean;
  /** Whether this album is monitored; null when it is not in the library. */
  monitored: boolean | null;
  /** Tracks on disk and in total; null when the album is not in the library. */
  trackFileCount: number | null;
  trackCount: number | null;
  /** Last automatic search of the indexers, as an ISO timestamp; null when there was none. */
  searchedAt: string | null;
  /** Why that search downloaded nothing, in plain words; null when it did, or there was none. */
  searchNote: string | null;
  genres: string[];
  tracks: Track[];
  /** Other releases by the same artist, for "More by". */
  more: ReleaseSummary[];
}

/** `PATCH /albums/:mbid` */
export interface UpdateAlbumRequest {
  monitored: boolean;
}

/** `POST /albums/:mbid` */
export interface AddAlbumRequest {
  artistMbid: string;
  /**
   * Go ahead even though the artist is unmonitored with other albums
   * still monitored, which monitoring it again resumes. Without it, that add
   * answers 409 with a message naming those albums.
   */
  resumeMonitoring?: boolean;
}

/** `PATCH /artists/:mbid`. Only what is given changes. */
export interface UpdateArtistRequest {
  monitored?: boolean;
  /** A quality profile, or null for the qualities in Settings, Library. */
  profileId?: number | null;
}

/** `PATCH /artists`: the same change to several artists of the library. Answers with UpdatedArtists. */
export interface UpdateArtistsRequest {
  mbids: string[];
  /**
   * Which of their albums to monitor, on top of the ones monitored already: `all`, the `latest`,
   * or only what they release from now on (`future`). `none` stops looking for anything of theirs.
   */
  monitor?: MonitorChoice | 'none';
  profileId?: number | null;
}

export interface UpdatedArtists {
  /** How many of them were in the library, and changed. */
  updated: number;
}

/** One 30-second preview of an artist not in the library, from Deezer. */
export interface PreviewTrack {
  deezerTrackId: number;
  title: string;
  albumTitle: string;
  /** Proxied cover URL, or null. */
  coverUrl: string | null;
  durationMs: number;
  /** `GET /previews/:deezerTrackId/audio`, relative to the base href. */
  audioUrl: string;
}

/** `GET /artists/:mbid/preview`: an artist's top tracks as previews, credited to Deezer. */
export interface ArtistPreview {
  artistMbid: string;
  artistName: string;
  /** The artist on deezer.com, for the credit. */
  deezerUrl: string;
  tracks: PreviewTrack[];
}
