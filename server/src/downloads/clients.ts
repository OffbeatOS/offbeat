import { DOWNLOAD_CLIENT_PROTOCOLS, type DownloadClientView, type FoundRelease, type PathMap, type TorrentRules } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { DelugeClient } from '../integrations/deluge/client.js';
import { NzbgetClient } from '../integrations/nzbget/client.js';
import { QbittorrentClient } from '../integrations/qbittorrent/client.js';
import { SabnzbdClient } from '../integrations/sabnzbd/client.js';
import { TransmissionClient } from '../integrations/transmission/client.js';
import { loadDownloadPath, saveDownloadPath } from '../music/options.js';
import { isInside } from '../music/paths.js';
import type { SettingsStore } from '../settings/store.js';
import type { DownloadClient } from './client.js';

const KEY = 'download-clients';
/** Where the only client was kept before there could be several. Its downloads carry this id too. */
const OLD_SABNZBD = 'sabnzbd';

const common = {
  id: z.string(),
  name: z.string(),
  url: z.string(),
  category: z.string(),
  priority: z.number(),
  enabled: z.boolean(),
  pathMap: z.object({ remote: z.string(), local: z.string() }).nullable(),
};
/** `ratio` and `hours` are never both null: that is `seeding: null`. */
const torrents = z.object({
  seeding: z.object({ ratio: z.number().nullable(), hours: z.number().nullable() }).nullable(),
  stalledHours: z.number().nullable(),
});
/** Until someone chooses otherwise, nothing is ever removed because of its ratio or age. */
export const DEFAULT_TORRENT_RULES: TorrentRules = { seeding: null, stalledHours: 24 };
const storedSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sabnzbd'), ...common, apiKey: z.string() }),
  z.object({ kind: z.literal('nzbget'), ...common, username: z.string(), password: z.string() }),
  z.object({ kind: z.literal('qbittorrent'), ...common, username: z.string(), password: z.string(), torrents }),
  z.object({ kind: z.literal('transmission'), ...common, username: z.string(), password: z.string(), torrents }),
  z.object({ kind: z.literal('deluge'), ...common, password: z.string(), torrents }),
]);
const oldSabnzbdSchema = z.object({ url: z.string(), apiKey: z.string(), category: z.string() });

/** Stored encrypted; only `toClientView` output may reach the browser. */
export type StoredClient = z.infer<typeof storedSchema>;

/** The connected clients, in the order they are tried. */
export function loadClients(store: SettingsStore): StoredClient[] {
  const saved = store.get(KEY, z.array(storedSchema));
  if (saved) return saved.sort((a, b) => a.priority - b.priority);
  const old = store.get(OLD_SABNZBD, oldSabnzbdSchema);
  if (!old) return [];
  return [{ kind: 'sabnzbd', id: OLD_SABNZBD, name: 'SABnzbd', ...old, priority: 1, enabled: true, pathMap: loadDownloadPath(store) }];
}

export function saveClients(store: SettingsStore, clients: StoredClient[]) {
  store.transaction(() => {
    store.set(KEY, clients, { encrypted: true });
    // Moved into the list by now.
    store.delete(OLD_SABNZBD);
    saveDownloadPath(store, null);
  });
}

/** Paths left from before, when no client is there to have them. */
export const suggestedPathMap = (store: SettingsStore): PathMap | null => (loadClients(store).length ? null : loadDownloadPath(store));

/** Where Offbeat sees finished downloads, for every client that has its own path for them. */
export const downloadFolders = (store: SettingsStore): string[] => {
  const maps = [...loadClients(store).map((client) => client.pathMap), suggestedPathMap(store)];
  return [...new Set(maps.filter((map) => map !== null).map((map) => map.local))];
};

/**
 * Whether a file could be one a torrent client still shares, and so must stay as it is. Where the
 * files of a client without its own path end up is not known, so then every file could be.
 */
export function mayBeShared(store: SettingsStore, file: string): boolean {
  return loadClients(store).some((client) => {
    if (DOWNLOAD_CLIENT_PROTOCOLS[client.kind] !== 'torrent') return false;
    return !client.pathMap || isInside(file, client.pathMap.local);
  });
}

/**
 * The first SABnzbd takes the id that downloads from before have. Every other id is new, so a
 * download can never be looked up in a client that did not have it.
 */
export function newClientId(kind: StoredClient['kind'], clients: StoredClient[]): string {
  if (kind === 'sabnzbd' && !clients.some((client) => client.id === OLD_SABNZBD)) return OLD_SABNZBD;
  return `${kind}-${randomBytes(6).toString('hex')}`;
}

export function toClientView(client: StoredClient): DownloadClientView {
  const { id, kind, name, url, category, priority, enabled, pathMap } = client;
  return {
    id,
    kind,
    name,
    url,
    keyEnding: client.kind === 'sabnzbd' ? client.apiKey.slice(-4) : null,
    username: 'username' in client ? client.username : null,
    category,
    priority,
    enabled,
    pathMap,
    torrents: rulesOf(client),
  };
}

const rulesOf = (client: StoredClient) => ('torrents' in client ? client.torrents : null);

export function connect(client: StoredClient, timeoutMs?: number): DownloadClient {
  switch (client.kind) {
    case 'sabnzbd':
      return new SabnzbdClient({ ...client, timeoutMs });
    case 'nzbget':
      return new NzbgetClient({ ...client, timeoutMs });
    case 'qbittorrent':
      return new QbittorrentClient({ ...client, timeoutMs });
    case 'transmission':
      return new TransmissionClient({ ...client, timeoutMs });
    case 'deluge':
      return new DelugeClient({ ...client, timeoutMs });
  }
}

export interface ConnectedClient {
  id: string;
  name: string;
  category: string;
  pathMap: PathMap | null;
  /** Null for a client that downloads from Usenet. */
  torrents: TorrentRules | null;
  client: DownloadClient;
}

/** The download clients as saved right now. */
export class DownloadClients {
  constructor(
    private readonly settings: SettingsStore,
    private readonly timeoutMs?: number,
  ) {}

  /** The ones that take new releases of this kind, first choice first. */
  ready(protocol: FoundRelease['protocol'] = 'usenet'): ConnectedClient[] {
    return loadClients(this.settings)
      .filter((client) => client.enabled)
      .map((client) => this.connected(client))
      .filter(({ client }) => client.protocol === protocol);
  }

  /** Every client that is not forgotten, by id. One that is off still has downloads to follow. */
  all(): Map<string, ConnectedClient> {
    return new Map(loadClients(this.settings).map((client) => [client.id, this.connected(client)]));
  }

  pathMap(id: string): PathMap | null {
    return loadClients(this.settings).find((client) => client.id === id)?.pathMap ?? null;
  }

  private connected(stored: StoredClient): ConnectedClient {
    const { id, name, category, pathMap } = stored;
    return { id, name, category, pathMap, torrents: rulesOf(stored), client: connect(stored, this.timeoutMs) };
  }
}
