/** One artist in the Library. */
export interface LibraryArtist {
  /** Offbeat's own id for the artist. */
  id: number;
  /** MusicBrainz artist id, the key used across every integration. */
  mbid: string;
  name: string;
  /** MusicBrainz's sort name ("Cure, The"), used for A to Z ordering. */
  sortName: string;
  monitored: boolean;
  /** ISO timestamp of when the artist was added. */
  addedAt: string;
  albumCount: number;
  /** Monitored albums that are out and have no files yet. */
  missingAlbums: number;
  sizeOnDisk: number;
  genres: string[];
  /**
   * Offbeat's image proxy URL, relative to `<base href>`, or null when there is
   * no photo.
   */
  imageUrl: string | null;
}

export type LibrarySyncState = 'never' | 'syncing' | 'ok' | 'error';

/** The scan of the music folders, as the Library page shows it. */
export interface LibrarySync {
  state: LibrarySyncState;
  /** ISO timestamp of the last finished scan, if any. */
  lastSyncedAt: string | null;
  /** Why the last attempt failed, written for people. Set when `state` is `error`. */
  error: string | null;
}

/** `GET /library` and `POST /library/refresh`. Both answer from the database at once. */
export interface LibraryResponse {
  artists: LibraryArtist[];
  sync: LibrarySync;
}
