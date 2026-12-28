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
