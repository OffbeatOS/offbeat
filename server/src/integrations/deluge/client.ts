import { z } from 'zod';
import { type DownloadClient, type DownloadJob, DownloadRefused, normalizeClientUrl } from '../../downloads/client.js';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { type Session, TorrentClientError, ask, clock, cookiesOf, idsOf, join, loginRefused, mayLogIn, sessionFor } from '../torrent-http.js';

const NAME = 'Deluge';
/** Its error number for a login that ran out. */
const NOT_LOGGED_IN = 1;

const torrentSchema = z.object({
  name: z.string(),
  state: z.string(),
  /** 0 to 100. */
  progress: z.number().catch(0),
  is_finished: z.boolean(),
  eta: z.number().nullish(),
  ratio: z.number().nullish(),
  seeding_time: z.number().nullish(),
  time_added: z.number().nullish(),
  download_payload_rate: z.number().catch(0),
  /** Deluge 2. */
  download_location: z.string().nullish(),
  /** Deluge 1.3. */
  save_path: z.string().nullish(),
});
type Torrent = z.infer<typeof torrentSchema>;
const FIELDS = Object.keys(torrentSchema.shape);

export interface DelugeOptions {
  url: string;
  password: string;
  timeoutMs?: number;
}

export const normalizeDelugeUrl = (raw: string) => normalizeClientUrl(raw, 'http://deluge:8112', /\/json$/i);

/** Deluge, over the JSON-RPC of its Web UI. Its Label plugin stands in for categories. */
export class DelugeClient implements DownloadClient {
  readonly protocol = 'torrent';
  readonly baseUrl: string;
  private readonly session: Session;

  constructor(private readonly options: DelugeOptions) {
    this.baseUrl = normalizeDelugeUrl(options.url);
    this.session = sessionFor(NAME, this.baseUrl, options.password);
  }

  async categories(): Promise<string[] | null> {
    // Someone is checking the login, so it is worth trying again.
    this.session.refused = null;
    return (await this.hasLabels()) ? this.call('label.get_labels', [], z.array(z.string())) : null;
  }

  ticket(file: ReleaseFile): string {
    return idsOf(NAME, file).join();
  }

  async sent(ticket: string): Promise<string[]> {
    // Asking for a torrent it does not have is an error in some versions, so the list comes first.
    const all = new Set(await this.call('core.get_session_state', [], z.array(z.string())));
    return ticket.split(',').filter((id) => all.has(id));
  }

  async add(file: ReleaseFile, name: string, category: string): Promise<string> {
    if (file.kind === 'nzb') throw new DownloadRefused('Deluge only downloads torrents');
    const id = await (file.kind === 'magnet'
      ? this.call('core.add_torrent_magnet', [file.uri, {}], z.string().nullable())
      : this.call('core.add_torrent_file', ['release.torrent', Buffer.from(file.content).toString('base64'), {}], z.string().nullable()));
    if (!id) throw new DownloadRefused(REFUSED);
    // It has the torrent by now, and a missing label is no reason to lose track of it.
    if (await this.hasLabels().catch(() => false)) await this.call('label.set_torrent', [id, category], z.unknown()).catch(() => undefined);
    return id.toLowerCase();
  }

  async jobs(ids: string[]): Promise<DownloadJob[]> {
    const there = ids.length ? await this.sent(ids.join()) : [];
    if (!there.length) return [];
    const torrents = await this.call('core.get_torrents_status', [{ id: there }, FIELDS], z.record(z.string(), z.unknown()));
    return Object.entries(torrents).flatMap(([id, found]): DownloadJob[] => {
      // Removed between the two calls: it comes without its fields.
      const parsed = torrentSchema.safeParse(found);
      if (!parsed.success) return [];
      const torrent = parsed.data;
      const state = stateOf(torrent);
      const folder = torrent.download_location || torrent.save_path;
      return [
        {
          id: id.toLowerCase(),
          state,
          progress: Math.min(1, Math.max(0, torrent.progress / 100)),
          // It writes "no idea" as 0.
          timeLeft: state === 'downloading' && torrent.eta ? clock(torrent.eta) : null,
          error: torrent.state === 'Error' ? 'Deluge stopped because of an error. Look there for the reason' : null,
          path: folder ? join(folder, torrent.name) : null,
          sharing: {
            ratio: torrent.ratio != null && torrent.ratio >= 0 ? torrent.ratio : null,
            seconds: torrent.seeding_time ?? null,
            addedAt: torrent.time_added ? torrent.time_added * 1000 : null,
          },
        },
      ];
    });
  }

  cancel(id: string): Promise<void> {
    return this.remove(id, true);
  }

  forget(id: string): Promise<void> {
    return this.remove(id, false);
  }

  private async remove(id: string, withFiles: boolean): Promise<void> {
    // Gone already is fine, and an error to Deluge.
    if ((await this.sent(id)).length) await this.call('core.remove_torrent', [id, withFiles], z.unknown());
  }

  private async hasLabels(): Promise<boolean> {
    return (await this.call('core.get_enabled_plugins', [], z.array(z.string()))).includes('Label');
  }

  private async call<T extends z.ZodType>(method: string, params: unknown[], schema: T): Promise<z.infer<T>> {
    if (this.session.token === null) await this.logIn();
    let answer = await this.send(method, params);
    if (answer.error?.code === NOT_LOGGED_IN) {
      await this.logIn();
      answer = await this.send(method, params);
    }
    if (answer.error) {
      // Its own words can repeat a magnet link, so they are not passed on.
      if (method.startsWith('core.add_torrent')) throw new DownloadRefused(REFUSED);
      throw new TorrentClientError('Deluge could not do what Offbeat asked. Its log says why.');
    }
    const parsed = schema.safeParse(answer.result);
    if (!parsed.success) throw notDeluge();
    return parsed.data;
  }

  /** Signs in to the Web UI, and has it connect to its Deluge when it is not connected yet. */
  private async logIn(): Promise<void> {
    mayLogIn(this.session);
    this.session.token = null;
    const login = await this.send('auth.login', [this.options.password]);
    if (login.error) throw notDeluge();
    if (login.result !== true) throw loginRefused(this.session, 'Deluge refused the password. It is the one of its Web UI.');
    this.session.token = login.cookie;
    this.session.refused = null;
    if ((await this.send('web.connected', [])).result === true) return;
    const hosts = z.array(z.array(z.unknown())).safeParse((await this.send('web.get_hosts', [])).result);
    const host = hosts.success ? hosts.data[0]?.[0] : undefined;
    if (host !== undefined) await this.send('web.connect', [host]);
    if ((await this.send('web.connected', [])).result === true) return;
    this.session.token = null;
    throw new TorrentClientError("Deluge's Web UI is not connected to a Deluge daemon. Open its Connection Manager and connect it.");
  }

  private async send(method: string, params: unknown[]) {
    const response = await ask(NAME, this.baseUrl, '/json', {
      method: 'POST',
      body: JSON.stringify({ method, params, id: 1 }),
      headers: { 'content-type': 'application/json', ...(this.session.token ? { cookie: this.session.token } : {}) },
      timeoutMs: this.options.timeoutMs,
      sending: method.startsWith('core.add_torrent'),
    });
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) throw notDeluge();
    if (!response.ok) throw new TorrentClientError(`Deluge returned an error (HTTP ${response.status}). Check its log.`);
    const answer = z
      .object({ result: z.unknown(), error: z.object({ code: z.number().nullish() }).nullish() })
      .safeParse(await response.json().catch(() => undefined));
    if (!answer.success) throw notDeluge();
    return { ...answer.data, cookie: cookiesOf(response) };
  }
}

const REFUSED = 'Deluge did not take this torrent. It may be damaged; its log says more.';
const notDeluge = () => new TorrentClientError("That address answered, but not like Deluge's Web UI. Check the port and any URL base.");

function stateOf(torrent: Torrent): DownloadJob['state'] {
  switch (torrent.state) {
    case 'Error':
      return 'stalled';
    case 'Moving':
    case 'Checking':
      return torrent.is_finished ? 'processing' : 'queued';
    case 'Downloading':
      return torrent.download_payload_rate > 0 ? 'downloading' : 'stalled';
    case 'Paused':
      return torrent.is_finished ? 'completed' : 'paused';
    case 'Seeding':
      // For a moment it calls itself that before it has started to move the files.
      return torrent.is_finished ? 'completed' : 'processing';
    default:
      return torrent.is_finished ? 'completed' : 'queued';
  }
}
