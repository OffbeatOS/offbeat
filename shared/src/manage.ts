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
