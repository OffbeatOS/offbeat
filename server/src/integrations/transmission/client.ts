import { z } from 'zod';
import { type DownloadClient, type DownloadJob, DownloadRefused, normalizeClientUrl } from '../../downloads/client.js';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { type Session, TorrentClientError, ask, clock, idsOf, join, loginRefused, mayLogIn, sessionFor } from '../torrent-http.js';

const NAME = 'Transmission';
const SESSION_HEADER = 'x-transmission-session-id';
/** Its number for trouble with the files themselves. The others are about trackers, and often pass. */
const LOCAL_ERROR = 3;

const torrentSchema = z.object({
  hashString: z.string(),
  name: z.string(),
  /** 0 stopped, 1 and 2 checking, 3 waiting to download, 4 downloading, 5 waiting to share, 6 sharing. */
  status: z.number(),
  percentDone: z.number(),
  /** Below 1 while a magnet link is still being looked up. */
  metadataPercentComplete: z.number(),
  rateDownload: z.number().catch(0),
  eta: z.number().nullish(),
  error: z.number().catch(0),
  downloadDir: z.string(),
  uploadRatio: z.number().nullish(),
  secondsSeeding: z.number().nullish(),
  addedDate: z.number().nullish(),
});
type Torrent = z.infer<typeof torrentSchema>;
const FIELDS = Object.keys(torrentSchema.shape);
const addedSchema = z.object({ hashString: z.string() });

export interface TransmissionOptions {
  url: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

/** Transmission's API is below `/transmission`, unless its settings say otherwise. */
export function normalizeTransmissionUrl(raw: string): string {
  const url = normalizeClientUrl(raw, 'http://transmission:9091', /\/(rpc|web)$/i);
  return new URL(url).pathname === '/' ? `${url}/transmission` : url;
}

/** Transmission, over its RPC. It has no categories, so Offbeat's is put on as a label. */
export class TransmissionClient implements DownloadClient {
  readonly protocol = 'torrent';
  readonly baseUrl: string;
  private readonly session: Session;

  constructor(private readonly options: TransmissionOptions) {
    this.baseUrl = normalizeTransmissionUrl(options.url);
    this.session = sessionFor(NAME, this.baseUrl, options.username, options.password);
  }

  async categories(): Promise<null> {
    // Someone is checking the login, so it is worth trying again.
    this.session.refused = null;
    await this.call('session-get', { fields: ['version'] }, z.object({ version: z.string() }));
    return null;
  }

  ticket(file: ReleaseFile): string {
    return idsOf(NAME, file).join();
  }

  async sent(ticket: string): Promise<string[]> {
    return (await this.torrents(ticket.split(','))).map((torrent) => torrent.hashString.toLowerCase());
  }

  async add(file: ReleaseFile, name: string, category: string): Promise<string> {
    if (file.kind === 'nzb') throw new DownloadRefused('Transmission only downloads torrents');
    const what = file.kind === 'magnet' ? { filename: file.uri } : { metainfo: Buffer.from(file.content).toString('base64') };
    const schema = z.object({ 'torrent-added': addedSchema.optional(), 'torrent-duplicate': addedSchema.optional() });
    const added = await this.call('torrent-add', { ...what, labels: [category] }, schema);
    const torrent = added['torrent-added'] ?? added['torrent-duplicate'];
    if (!torrent) throw new DownloadRefused(REFUSED);
    return torrent.hashString.toLowerCase();
  }

  async jobs(ids: string[]): Promise<DownloadJob[]> {
    if (!ids.length) return [];
    return (await this.torrents(ids)).map((torrent) => {
      const done = torrent.percentDone >= 1 && torrent.metadataPercentComplete >= 1;
      const state = stateOf(torrent, done);
      return {
        id: torrent.hashString.toLowerCase(),
        state,
        progress: torrent.metadataPercentComplete < 1 ? 0 : Math.min(1, Math.max(0, torrent.percentDone)),
        timeLeft: state === 'downloading' ? clock(torrent.eta) : null,
        error: torrent.error === LOCAL_ERROR ? 'Transmission reports a problem with the files. Look there for the reason' : null,
        path: join(torrent.downloadDir, torrent.name),
        sharing: {
          // -1 and -2 stand for "nothing yet" and "endless".
          ratio: torrent.uploadRatio != null && torrent.uploadRatio >= 0 ? torrent.uploadRatio : null,
          seconds: torrent.secondsSeeding ?? null,
          addedAt: torrent.addedDate ? torrent.addedDate * 1000 : null,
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
    await this.call('torrent-remove', { ids: [id], 'delete-local-data': withFiles }, z.unknown());
  }

  private async torrents(ids: string[]): Promise<Torrent[]> {
    return (await this.call('torrent-get', { ids, fields: FIELDS }, z.object({ torrents: z.array(torrentSchema) }))).torrents;
  }

  private async call<T extends z.ZodType>(method: string, args: object, schema: T): Promise<z.infer<T>> {
    mayLogIn(this.session);
    let response = await this.send(method, args);
    if (response.status === 409) {
      // How it hands out session ids, to keep other websites out. Nothing was done with the request.
      this.session.token = response.headers.get(SESSION_HEADER);
      if (!this.session.token) throw notTransmission();
      response = await this.send(method, args);
    }
    if (response.status === 401) throw loginRefused(this.session, 'Transmission refused the username or password.');
    if (response.status === 403) throw new TorrentClientError("Transmission refused Offbeat's address. Add it to rpc-whitelist in Transmission's settings.");
    if (response.status === 421) {
      throw new TorrentClientError(`Transmission refused the name ${new URL(this.baseUrl).hostname}. Add it to rpc-host-whitelist in Transmission's settings.`);
    }
    if (response.status === 404 || response.status === 409 || (response.status >= 300 && response.status < 400)) throw notTransmission();
    if (!response.ok) throw new TorrentClientError(`Transmission returned an error (HTTP ${response.status}). Check its log.`);
    const answer = z.object({ result: z.string(), arguments: z.unknown() }).safeParse(await response.json().catch(() => undefined));
    if (!answer.success) throw notTransmission();
    if (answer.data.result !== 'success') {
      // Its own words can repeat a magnet link, so they are not passed on.
      if (method === 'torrent-add') throw new DownloadRefused(REFUSED);
      throw new TorrentClientError('Transmission could not do what Offbeat asked. Its log says why.');
    }
    const parsed = schema.safeParse(answer.data.arguments);
    if (!parsed.success) throw notTransmission();
    return parsed.data;
  }

  private send(method: string, args: object) {
    const { username, password, timeoutMs } = this.options;
    return ask(NAME, this.baseUrl, '/rpc', {
      method: 'POST',
      body: JSON.stringify({ method, arguments: args }),
      headers: {
        'content-type': 'application/json',
        ...(username || password ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` } : {}),
        ...(this.session.token ? { [SESSION_HEADER]: this.session.token } : {}),
      },
      timeoutMs,
      sending: method === 'torrent-add',
    });
  }
}

const REFUSED = 'Transmission did not take this torrent. It may be damaged; its log says more.';
const notTransmission = () => new TorrentClientError("That address answered, but not like Transmission's RPC. Check the port and any URL base.");

function stateOf(torrent: Torrent, done: boolean): DownloadJob['state'] {
  if (torrent.error === LOCAL_ERROR) return 'stalled';
  switch (torrent.status) {
    case 0:
      return done ? 'completed' : 'paused';
    case 1:
    case 2:
      return done ? 'processing' : 'queued';
    case 3:
      return 'queued';
    case 4:
      return torrent.rateDownload > 0 ? 'downloading' : 'stalled';
    default:
      return done ? 'completed' : 'stalled';
  }
}
