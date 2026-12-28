import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { type DownloadClient, type DownloadJob, DownloadRefused, type JobState, normalizeClientUrl } from '../../downloads/client.js';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { type Ask, TorrentClientError, ask, clock, cookiesOf, idsOf, loginRefused, mayLogIn, sessionFor } from '../torrent-http.js';

const NAME = 'qBittorrent';
/** Web API of qBittorrent 4.3.2, the first that can be told to give each torrent a folder of its own. */
const OLDEST_API = [2, 7] as const;
/** How often to look which of its two ids a torrent got, right after it was sent. */
const LOOKS = 5;

const torrentSchema = z.object({
  hash: z.string(),
  state: z.string(),
  progress: z.number().catch(0),
  eta: z.number().nullish(),
  ratio: z.number().nullish(),
  /** Seconds. */
  seeding_time: z.number().nullish(),
  added_on: z.number().nullish(),
  save_path: z.string().nullish(),
  /** The torrent's own folder or file. The same as `save_path` when its files are loose in there. */
  content_path: z.string().nullish(),
});

export interface QbittorrentOptions {
  url: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

export const normalizeQbittorrentUrl = (raw: string) => normalizeClientUrl(raw, 'http://qbittorrent:8080', /\/api(\/v2)?$/i);

/** qBittorrent, over its Web API. */
export class QbittorrentClient implements DownloadClient {
  readonly protocol = 'torrent';
  readonly baseUrl: string;
  private readonly session;

  constructor(private readonly options: QbittorrentOptions) {
    this.baseUrl = normalizeQbittorrentUrl(options.url);
    this.session = sessionFor(NAME, this.baseUrl, options.username, options.password);
  }

  async categories(): Promise<string[]> {
    // Someone is checking the login, so it is worth trying again.
    this.session.refused = null;
    const version = await (await this.call('/app/webapiVersion')).text();
    const [major = 0, minor = 0] = version.split('.').map(Number);
    if (!/^\d+\.\d+/.test(version)) throw notQbittorrent();
    if (major < OLDEST_API[0] || (major === OLDEST_API[0] && minor < OLDEST_API[1])) {
      throw new TorrentClientError('This qBittorrent is too old. Offbeat needs version 4.3.2 or newer.');
    }
    return Object.keys(await this.read('/torrents/categories', z.record(z.string(), z.unknown())));
  }

  ticket(file: ReleaseFile): string {
    return idsOf(NAME, file).join();
  }

  async sent(ticket: string): Promise<string[]> {
    return (await this.torrents(ticket.split(','))).map((torrent) => torrent.hash);
  }

  async add(file: ReleaseFile, name: string, category: string, ticket = this.ticket(file)): Promise<string> {
    const form = new FormData();
    if (file.kind === 'magnet') form.set('urls', file.uri);
    else form.set('torrents', new File([file.content as Uint8Array<ArrayBuffer>], 'release.torrent', { type: 'application/x-bittorrent' }));
    form.set('category', category);
    // A folder of its own, so its files can be told from other downloads.
    form.set('contentLayout', 'Subfolder');
    const response = await this.call('/torrents/add', { method: 'POST', body: form, sending: true, timeoutMs: this.options.timeoutMs });
    if (/^fails/i.test(await response.text())) throw new DownloadRefused(REFUSED);
    const ids = ticket.split(',');
    // One made in both versions of the format gets either id, depending on how qBittorrent was built.
    for (let i = 0; ids.length > 1 && i < LOOKS; i++) {
      const found = await this.sent(ticket).catch(() => []);
      if (found[0]) return found[0];
      await sleep(300);
    }
    return ids[0]!;
  }

  async jobs(ids: string[]): Promise<DownloadJob[]> {
    if (!ids.length) return [];
    return (await this.torrents(ids)).map((torrent) => {
      const [state, error] = stateOf(torrent.state, torrent.progress);
      const loose = !torrent.content_path || trimmed(torrent.content_path) === trimmed(torrent.save_path ?? '');
      return {
        id: torrent.hash,
        state,
        progress: Math.min(1, Math.max(0, torrent.progress)),
        timeLeft: state === 'downloading' ? clock(torrent.eta) : null,
        error,
        // Loose files cannot be told from those of other downloads, so there is no path to give.
        path: loose ? null : torrent.content_path!,
        sharing: {
          ratio: torrent.ratio ?? null,
          seconds: torrent.seeding_time ?? null,
          addedAt: torrent.added_on ? torrent.added_on * 1000 : null,
        },
      };
    });
  }

  cancel(id: string): Promise<void> {
    return this.remove(id, true);
  }

  forget(id: string): Promise<void> {
    return this.remove(id, false);
  }

  private async remove(id: string, withFiles: boolean): Promise<void> {
    await this.call('/torrents/delete', { method: 'POST', body: new URLSearchParams({ hashes: id, deleteFiles: String(withFiles) }) });
  }

  private torrents(ids: string[]) {
    // In the body, since a long list would not fit in an address.
    return this.read('/torrents/info', z.array(torrentSchema), { method: 'POST', body: new URLSearchParams({ hashes: ids.join('|') }) });
  }

  private async read<T extends z.ZodType>(path: string, schema: T, init: Ask = {}): Promise<z.infer<T>> {
    const response = await this.call(path, init);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw notQbittorrent();
    return parsed.data;
  }

  private async call(path: string, init: Ask = {}): Promise<Response> {
    if (this.session.token === null) await this.logIn();
    let response = await this.send(path, init);
    if (response.status === 403) {
      // The login ran out. Nothing was done with the request.
      await this.logIn();
      response = await this.send(path, init);
    }
    if (response.status === 401 || response.status === 403) throw new TorrentClientError('qBittorrent refused access. Check the username and password.');
    if (path === '/torrents/add' && (response.status === 409 || response.status === 415)) throw new DownloadRefused(REFUSED);
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) throw notQbittorrent();
    if (!response.ok) throw new TorrentClientError(`qBittorrent returned an error (HTTP ${response.status}). Check its log.`);
    return response;
  }

  private async logIn(): Promise<void> {
    mayLogIn(this.session);
    const { username, password } = this.options;
    const response = await ask(NAME, this.baseUrl, '/api/v2/auth/login', {
      method: 'POST',
      body: new URLSearchParams({ username, password }),
      timeoutMs: this.options.timeoutMs,
    });
    if (response.status === 403) throw loginRefused(this.session, 'qBittorrent shut Offbeat out after too many wrong logins. Restart qBittorrent, or wait an hour, then check the username and password.');
    if (response.status === 401 || /^fails/i.test(await response.text())) {
      throw loginRefused(this.session, 'qBittorrent refused the username or password. They are in its settings, under Web UI.');
    }
    if (!response.ok) throw notQbittorrent();
    // Empty when qBittorrent asks no login of this address.
    this.session.token = cookiesOf(response);
    this.session.refused = null;
  }

  private send(path: string, init: Ask) {
    return ask(NAME, this.baseUrl, `/api/v2${path}`, {
      timeoutMs: this.options.timeoutMs,
      ...init,
      headers: { ...(this.session.token ? { cookie: this.session.token } : {}), ...init.headers },
    });
  }
}

const REFUSED = 'qBittorrent did not take this torrent. It may be damaged; its log says more.';
const notQbittorrent = () => new TorrentClientError("That address answered, but not like qBittorrent's Web API. Check the port and any URL base.");
const trimmed = (folder: string) => folder.replace(/[\\/]+$/, '');

function stateOf(state: string, progress: number): [JobState, string | null] {
  switch (state) {
    case 'downloading':
    case 'forcedDL':
      return ['downloading', null];
    // No one has told it yet what is in a magnet link.
    case 'metaDL':
    case 'forcedMetaDL':
    case 'stalledDL':
      return ['stalled', null];
    case 'pausedDL':
    case 'stoppedDL':
      return ['paused', null];
    case 'uploading':
    case 'forcedUP':
    case 'stalledUP':
    case 'queuedUP':
    case 'pausedUP':
    case 'stoppedUP':
      return ['completed', null];
    case 'checkingUP':
      return ['processing', null];
    case 'moving':
      return [progress >= 1 ? 'processing' : 'queued', null];
    case 'error':
      return ['stalled', 'qBittorrent stopped because of an error. Look there for the reason'];
    case 'missingFiles':
      return ['stalled', 'qBittorrent cannot find the files it downloaded'];
    default:
      return ['queued', null];
  }
}
