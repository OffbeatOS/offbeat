import type { ReleaseQuality } from './finder.js';

/** `GET /manage/artists/:mbid/removal` and `GET /manage/albums/:mbid/removal`: what removing it would do. Needs the delete permission. */
export interface RemovalPreview {
  title: string;
  /** Files of it, with their size in bytes. */
  files: number;
  bytes: number;
  /** Downloads of it that would be stopped. */
  downloads: number;
  /** Where its files would go. */
  recycleFolders: string[];
}

/** `POST /manage/artists/:mbid/remove` and `POST /manage/albums/:mbid/remove`. */
export interface RemoveRequest {
  /** Also move its files, and the covers and such beside them, to the recycle folder. Otherwise they stay and belong to no album. */
  withFiles: boolean;
}

/** `POST /manage/files/remove`: moves single files to the recycle folder, all or none. */
export interface RemoveFilesRequest {
  ids: number[];
}

/** `GET /manage/artists/:mbid/rename` and `GET /manage/albums/:mbid/rename` (admins): what renaming to the template in Settings would do. */
export interface RenamePlan {
  /** Says which preview is meant when renaming; another one is needed once files change. */
  token: string;
  /** Files that would get another name, with paths inside their music folder. */
  files: RenamedFile[];
  /** Files that have the right name already. */
  unchanged: number;
  /** Covers, lyrics, and other files beside the music that move along. */
  beside: number;
}

export interface RenamedFile {
  id: number;
  from: string;
  to: string;
  /** Why it keeps its old name, or null when it will be renamed. */
  problem: string | null;
}

/** `POST` to the same addresses: renames as previewed. Answers with RenameResult. */
export interface RenameRequest {
  token: string;
}

export interface RenameResult {
  renamed: number;
}

/** What to sort by hand: the files of a blocked download, or those in a folder. */
export type ImportSource = { downloadId: number } | { path: string };

/** `GET /manage/import/folders?path=` (admins): folders to choose from. Only music folders and finished downloads can be looked into. */
export interface ImportFolders {
  /** The folder this is about. Null at the start, which lists `places` and `unmatched` instead. */
  path: string | null;
  /** Null at the top of a place. */
  parent: string | null;
  /** Names of the folders in it. */
  folders: string[];
  /** Audio files right in it. */
  files: number;
  places: { path: string; kind: 'library' | 'downloads' }[];
  /** Folders with files that belong to no album. */
  unmatched: { path: string; files: number }[];
}

/** `POST /manage/import/look` (admins) with an ImportSource. */
export interface ImportLook {
  groups: ImportGroup[];
  /** Files that are damaged or not really audio. */
  unreadable: string[];
  /** Whether importing moves files into the library. False when all of them are in a music folder already. */
  moves: boolean;
  download: { id: number; title: string; error: string | null } | null;
}

/** Files that look like one album. */
export interface ImportGroup {
  /** What tags or folder names say. */
  artist: string | null;
  album: string | null;
  /** The album Offbeat thinks it is. */
  albumMbid: string | null;
  files: ImportFile[];
}

export interface ImportFile {
  path: string;
  /** Its path below the folder that was looked at. */
  name: string;
  size: number;
  modifiedAt: number;
  quality: ReleaseQuality;
  durationMs: number | null;
  title: string | null;
  track: number | null;
  /** The album in the library it is on now. */
  albumMbid: string | null;
  /** The track it is on now, as "disc-number". */
  albumTrack: string | null;
}

/** `POST /manage/import/match` (admins): an album's track list, and which files fit it. */
export interface ImportMatchRequest {
  source: ImportSource;
  albumMbid: string;
  paths: string[];
}

export interface ImportAlbum {
  mbid: string;
  title: string;
  artist: string;
  year: number | null;
  releaseMbid: string | null;
  tracks: { medium: number; position: number; title: string; durationMs: number | null; hasFile: boolean }[];
  matches: { path: string; medium: number; position: number }[];
}

/** Where one file belongs. Size and time say which file was meant, in case it changed since. */
export interface ImportChoice {
  path: string;
  size: number;
  modifiedAt: number;
  albumMbid: string;
  releaseMbid: string | null;
  /** Null for a file of the album that is not on its track list. */
  track: { medium: number; position: number } | null;
}

/** `POST /manage/import` (admins): imports these files, all or none. */
export interface ManualImportRequest {
  source: ImportSource;
  files: ImportChoice[];
}

export interface ManualImportResult {
  files: number;
  upgraded: boolean;
}

/** `GET /manage/albums/:mbid/files` (delete permission): what is on disk of an album. */
export interface AlbumFile {
  id: number;
  /** Below its music folder. */
  path: string;
  size: number;
  quality: ReleaseQuality;
  /** The track it is, like "1-3" on albums with several discs, or null for one that is on none. */
  track: string | null;
  title: string | null;
}

/** `GET /manage/recycle` (admins). Files there were removed or replaced. Nothing is deleted from it by itself. */
export interface RecycleView {
  folders: { path: string; files: number; bytes: number }[];
  files: number;
  bytes: number;
}

/** `POST /manage/recycle/empty` (admins): deletes what the view showed, for good. Refused when there is more or less by now. */
export interface EmptyRecycleRequest {
  files: number;
  bytes: number;
}

/** `GET /manage/albums/:mbid/editions` (admins). `PUT /manage/albums/:mbid/edition` with an id chooses one. */
export interface AlbumEditionView {
  releaseMbid: string;
  date: string | null;
  /** Like "Official" or "Promotion", as MusicBrainz says. */
  status: string | null;
  /** Like "2 x CD". */
  format: string;
  tracks: number;
  current: boolean;
}

/** `GET /manage/artists/:mbid/folder` (admins). `PUT` with a root folder id chooses where new albums go. */
export interface ArtistFolderView {
  folders: { id: number; path: string; files: number }[];
  /** The music folder new albums go to, or null when Offbeat chooses. */
  current: number | null;
}
