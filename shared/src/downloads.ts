export type DownloadClientKind = 'sabnzbd' | 'nzbget' | 'qbittorrent' | 'transmission' | 'deluge';

export const DOWNLOAD_CLIENT_NAMES: Record<DownloadClientKind, string> = {
  sabnzbd: 'SABnzbd',
  nzbget: 'NZBGet',
  qbittorrent: 'qBittorrent',
  transmission: 'Transmission',
  deluge: 'Deluge',
};

/** What each downloads. */
export const DOWNLOAD_CLIENT_PROTOCOLS: Record<DownloadClientKind, 'usenet' | 'torrent'> = {
  sabnzbd: 'usenet',
  nzbget: 'usenet',
  qbittorrent: 'torrent',
  transmission: 'torrent',
  deluge: 'torrent',
};

/** What Offbeat does with its torrents in a client. */
export interface TorrentRules {
  /**
   * When an imported torrent is removed there, with the files it downloaded: as soon as one of
   * these is reached. The library keeps its own copy. Null leaves torrents alone.
   */
  seeding: { ratio: number | null; hours: number | null } | null;
  /** After how long without progress a torrent Offbeat picked itself is given up on. Null waits forever. */
  stalledHours: number | null;
}

/** The same folder at two paths: `remote` as the download client sees it, `local` as Offbeat does. */
export interface PathMap {
  remote: string;
  local: string;
}

/** A connected download client. Its key or password never leaves the server. */
export interface DownloadClientView {
  id: string;
  kind: DownloadClientKind;
  name: string;
  url: string;
  /** SABnzbd: the last four characters of the API key. */
  keyEnding: string | null;
  /** NZBGet, qBittorrent, and Transmission: who Offbeat signs in as. */
  username: string | null;
  /** The category downloads are filed under there. */
  category: string;
  /** Lower goes first; the next one is tried when a client is down or refuses. */
  priority: number;
  /** Off means no new downloads. What it already has is still followed and imported. */
  enabled: boolean;
  /** Null when both see finished downloads at the same path. */
  pathMap: PathMap | null;
  /** Null for a client that downloads from Usenet. */
  torrents: TorrentRules | null;
}

/** `GET /settings/download-clients`, and the answer to every change there. In the order they are tried. */
export interface DownloadClientsView {
  clients: DownloadClientView[];
  /** Paths saved before any client was connected, to start a new one with. */
  suggestedPathMap: PathMap | null;
}

/**
 * `POST /settings/download-clients` and `PUT /settings/download-clients/:id`. Checked with the
 * client before it is saved, unless it is off. The kind of an existing one cannot change.
 */
export interface DownloadClientRequest {
  kind: DownloadClientKind;
  name: string;
  url: string;
  /** SABnzbd. Leave out to keep the saved key (only when the address stays the same). */
  apiKey?: string;
  /** NZBGet, qBittorrent, and Transmission. */
  username?: string;
  /** All but SABnzbd. Leave out to keep the saved one (only when the address and username stay the same). */
  password?: string;
  category: string;
  priority: number;
  enabled: boolean;
  pathMap: PathMap | null;
  /** For torrent clients. Left out, it stays as it was: at first, torrents are left alone and given up on after a day. */
  torrents?: TorrentRules;
}
// `DELETE /settings/download-clients/:id` forgets a client. Its downloads go on there, but Offbeat stops following them.

/** `DELETE /activity/:id`. */
export interface RemoveActivityRequest {
  /** Also take the files out of the downloads folder (to the recycle folder), and the job out of the client's history. */
  deleteFiles?: boolean;
}
