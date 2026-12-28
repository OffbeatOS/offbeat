import type { ReleaseQuality } from './finder.js';

/** Which albums of a newly added artist to monitor. Later releases are monitored in every case. */
export type MonitorChoice = 'all' | 'latest' | 'future';

/** How the library is kept. Stored as one setting; every field has a default. */
export interface LibraryOptions {
  /** Monitor artists added as a whole (album adds always monitor just that album). */
  monitorArtists: boolean;
  monitorAlbums: MonitorChoice;
  /** Search the indexers for what was just added. */
  searchOnAdd: boolean;
  /** Search for monitored albums that are missing, and new releases, on a schedule. */
  searchAutomatically: boolean;
  /** Acceptable qualities, best first. Others are never picked automatically. */
  qualities: ReleaseQuality[];
  /** Keep looking for something better until this quality is reached; null never upgrades. */
  upgradeUntil: ReleaseQuality | null;
  /**
   * File names inside a root folder, `/` between folders. Tokens: {artist} {album} {year}
   * {disc} {track} {track:00} {title} {quality}. The extension is added.
   */
  naming: string;
  /** Where replaced files are moved. Null means `.offbeat-recycle` in their root folder. */
  recycleFolder: string | null;
}

export interface RootFolderView {
  id: number;
  path: string;
  readable: boolean;
  writable: boolean;
  freeBytes: number | null;
  /** Why it cannot be read or written, in plain words. */
  problem: string | null;
}

export interface ScanStatus {
  state: 'never' | 'running' | 'done' | 'failed';
  /** Files looked at so far, and in total once known. */
  scanned: number;
  total: number | null;
  /** Files that matched an album, and ones that did not. */
  matched: number;
  unmatched: number;
  finishedAt: string | null;
  error: string | null;
}

/** `GET /settings/library` (admins). */
export interface LibrarySettingsView {
  options: LibraryOptions;
  rootFolders: RootFolderView[];
  /**
   * When SABnzbd sees its finished downloads at another path than Offbeat does:
   * `remote` is SABnzbd's path, `local` is Offbeat's.
   */
  downloadPath: { remote: string; local: string } | null;
  scan: ScanStatus;
  /** An example of `options.naming`. */
  namingExample: string;
}

/** `PUT /settings/library`. Only what is given changes; answers with LibrarySettingsView. */
export interface LibrarySettingsRequest {
  options?: Partial<LibraryOptions>;
  downloadPath?: { remote: string; local: string } | null;
}

/** `POST /settings/library/folders`. Checked before it is saved; then it is scanned. Answers with LibrarySettingsView. */
export interface AddRootFolderRequest {
  path: string;
}
// `DELETE /settings/library/folders/:id` forgets a folder and its files in Offbeat; nothing on disk is touched.
// `POST /library/scan` (admins) starts a scan; `GET /library/scan` answers with ScanStatus (any signed-in user).

/** `GET /library/unmatched` (admins): files that belong to no album. */
export interface UnmatchedFile {
  id: number;
  path: string;
  artist: string | null;
  album: string | null;
  title: string | null;
}
