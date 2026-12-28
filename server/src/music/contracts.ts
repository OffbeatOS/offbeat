import type { FoundRelease, PathMap, ReleaseQuality, ScanStatus } from '@offbeat/shared';
import type { musicAlbums, musicArtists, musicFiles, musicTracks } from '../db/schema.js';

export type MusicArtist = typeof musicArtists.$inferSelect;
export type MusicAlbum = typeof musicAlbums.$inferSelect;
export type MusicTrack = typeof musicTracks.$inferSelect;
export type MusicFile = typeof musicFiles.$inferSelect;

/** What the parts of the library offer each other. Rows are read straight from the database. */

/** Brings artists and albums in from MusicBrainz, and keeps them current (`metadata.ts`). */
export interface Metadata {
  start(): void;
  stop(): void;
  /**
   * The artist's row, created from MusicBrainz with its albums when missing. An existing
   * artist is returned unchanged. `monitor` picks which albums; `none` for files found on disk.
   */
  ensureArtist(mbid: string, monitor: 'all' | 'latest' | 'future' | 'none'): Promise<MusicArtist>;
  /** The album's row with its tracks loaded; adds its artist (monitoring nothing) when missing. */
  ensureAlbum(releaseGroupMbid: string): Promise<{ album: MusicAlbum; tracks: MusicTrack[] }>;
  /** Uses this edition's track list, when a file or download turns out to be another edition. Keeps file links. */
  useRelease(albumId: number, releaseMbid: string): Promise<MusicTrack[]>;
  /** Finds the release group for what tags or a folder say, best guess first. */
  identify(hint: { artist: string; album: string; year?: number | null; trackCount?: number | null }): Promise<{ releaseGroupMbid: string; score: number }[]>;
  /** Called with ids of monitored albums that were not there before a refresh. */
  onNewAlbums: ((albumIds: number[]) => void) | null;
}

export type ImportResult =
  | { status: 'imported'; files: number; upgraded: boolean }
  /** Nothing was changed. `reasons` are plain words for the person who has to act. */
  | { status: 'blocked'; reasons: string[] };

/** Files on disk: scanning, importing, naming, recycling (`files.ts` and friends). */
export interface MusicFileStore {
  start(): void;
  stop(): void;
  scan(): Promise<void>;
  scanStatus(): ScanStatus;
  /**
   * Moves a finished download into the library. `path` is as the download client sees it, and `pathMap`
   * says where that is for Offbeat (left out when it is the same). `force` accepts a poor match.
   * `title` is what the job was called there: in a folder without that name, only the music is cleaned up.
   * `shared` files are left exactly as they are, because a torrent client goes on sharing them.
   */
  importDownload(input: { path: string; title: string; pathMap?: PathMap | null; albumMbid: string; quality: ReleaseQuality; force?: boolean; shared?: boolean }): Promise<ImportResult>;
}

/** Finding and fetching what is wanted (`acquisition.ts`). */
export interface Acquisition {
  start(): void;
  stop(): void;
  /** Searches the indexers for these albums and downloads the best acceptable release. Returns at once. */
  search(albumIds: number[]): void;
  /** Album ids being searched now or waiting for it. */
  searching(): number[];
}

/** Whether a release is good enough to download by itself, given what is already there. */
export type Pick = (releases: FoundRelease[], current: ReleaseQuality | null) => FoundRelease | null;
