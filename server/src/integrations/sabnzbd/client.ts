import { z } from 'zod';
import { type DownloadClient, DownloadClientError, type DownloadJob, DownloadRefused, type JobState, limiterFor, normalizeClientUrl, plainName } from '../../downloads/client.js';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { ResponseTooLarge, fetchBuffered } from '../http.js';

/** A SABnzbd call that failed, with a message written for the person configuring it. */
export class SabnzbdError extends DownloadClientError {}

const DEFAULT_TIMEOUT_MS = 8000;
/** Taking in a large NZB is slower than answering a question. */
const ADD_TIMEOUT_MS = 30_000;
const MAX_BYTES = 10 * 1024 * 1024;

const queueSchema = z.object({
  queue: z.object({
    paused: z.boolean().nullish(),
    slots: z.array(
      z.object({
        nzo_id: z.string(),
        status: z.string(),
        // SABnzbd sends numbers as text.
        mb: z.coerce.number().catch(0),
        mbleft: z.coerce.number().catch(0),
        timeleft: z.string().nullish(),
      }),
    ),
  }),
});
const historySchema = z.object({
  history: z.object({
    slots: z.array(
      z.object({ nzo_id: z.string(), status: z.string(), fail_message: z.string().nullish(), storage: z.string().nullish() }),
    ),
  }),
});

const sentQueueSchema = z.object({ queue: z.object({ slots: z.array(z.object({ nzo_id: z.string(), filename: z.string(), cat: z.string().nullish() })) }) });
const sentHistorySchema = z.object({ history: z.object({ slots: z.array(z.object({ nzo_id: z.string(), name: z.string(), category: z.string().nullish() })) }) });

export interface SabnzbdClientOptions {
  url: string;
  apiKey: string;
  timeoutMs?: number;
}

export const normalizeSabnzbdUrl = (raw: string) => normalizeClientUrl(raw, 'http://sabnzbd:8080', /\/api$/i);

/** SABnzbd: takes NZB files, and says how their downloads are doing. */
export class SabnzbdClient implements DownloadClient {
  readonly protocol = 'usenet';
  readonly baseUrl: string;

  constructor(private readonly options: SabnzbdClientOptions) {
    this.baseUrl = normalizeSabnzbdUrl(options.url);
  }

  async categories(): Promise<string[]> {
    return (await this.call({ mode: 'get_cats' }, z.object({ categories: z.array(z.string()) }))).categories;
  }

  /** SABnzbd makes up the id itself, so before that there is only the name. */
  ticket(_file: ReleaseFile, name: string): string {
    return name;
  }

  async sent(ticket: string, category: string): Promise<string[]> {
    const { queue } = await this.call({ mode: 'queue', limit: '0' }, sentQueueSchema);
    const { history } = await this.call({ mode: 'history', limit: '200' }, sentHistorySchema);
    const wanted = plainName(ticket);
    const mine = (name: string, cat: string | null | undefined) => wanted !== '' && plainName(name) === wanted && (!cat || cat.toLowerCase() === category.toLowerCase());
    return [...queue.slots.filter((slot) => mine(slot.filename, slot.cat)), ...history.slots.filter((slot) => mine(slot.name, slot.category))].map((slot) => slot.nzo_id);
  }

  async add(release: ReleaseFile, name: string, category: string): Promise<string> {
    if (release.kind !== 'nzb') throw new DownloadRefused('SABnzbd only downloads from Usenet');
    const file = new File([release.content], `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.nzb`, { type: 'application/x-nzb' });
    const { nzo_ids } = await this.call(
      { mode: 'addfile', nzbname: name, cat: category },
      z.object({ nzo_ids: z.array(z.string()).nullish() }),
      { file, timeoutMs: this.options.timeoutMs ?? ADD_TIMEOUT_MS },
    );
    if (!nzo_ids?.[0]) {
      throw new DownloadRefused('SABnzbd did not take this download. It may be a duplicate or a damaged file; its log says which.');
    }
    return nzo_ids[0];
  }

  async jobs(ids: string[]): Promise<DownloadJob[]> {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const which = { nzo_ids: ids.join(','), limit: String(Math.max(200, ids.length)) };
    // The queue first: a job that moves on between the two calls is then still seen, in the history.
    const { queue } = await this.call({ mode: 'queue', ...which }, queueSchema);
    const { history } = await this.call({ mode: 'history', ...which }, historySchema);
    const jobs = new Map<string, DownloadJob>();
    for (const slot of queue.slots) {
      const progress = slot.mb > 0 ? Math.min(1, Math.max(0, (slot.mb - slot.mbleft) / slot.mb)) : 0;
      const state = queueState(slot.status, progress, queue.paused === true);
      jobs.set(slot.nzo_id, {
        id: slot.nzo_id,
        state,
        progress,
        // Days are split off with a colon here, and with a dot everywhere else in Offbeat.
        timeLeft: state === 'downloading' ? (slot.timeleft?.replace(/^(\d+):(\d+:\d+:\d+)$/, '$1.$2') ?? null) : null,
        error: null,
        path: null,
      });
    }
    for (const slot of history.slots) {
      const status = slot.status.toLowerCase();
      jobs.set(slot.nzo_id, {
        id: slot.nzo_id,
        state: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'processing',
        progress: null,
        timeLeft: null,
        error: slot.fail_message?.trim() || null,
        path: slot.storage || null,
      });
    }
    return [...jobs.values()].filter((job) => wanted.has(job.id));
  }

  async cancel(id: string): Promise<void> {
    await this.call({ mode: 'queue', name: 'delete', value: id, del_files: '1' }, z.unknown());
  }

  /** SABnzbd 4.3 and newer keep it in the history's archive. What is left of a failed job stays on disk there. */
  async forget(id: string): Promise<void> {
    await this.call({ mode: 'history', name: 'delete', value: id }, z.unknown());
  }

  private async call<T extends z.ZodType>(
    params: Record<string, string>,
    schema: T,
    { file, timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS }: { file?: File; timeoutMs?: number } = {},
  ): Promise<z.infer<T>> {
    return limiterFor(this.baseUrl).schedule(() => this.send(params, schema, file, timeoutMs));
  }

  private async send<T extends z.ZodType>(params: Record<string, string>, schema: T, file: File | undefined, timeoutMs: number): Promise<z.infer<T>> {
    const where = new URL(this.baseUrl).host;
    // In the body, never the address, so the key stays out of access logs.
    const body = new FormData();
    for (const [key, value] of Object.entries({ ...params, output: 'json', apikey: this.options.apiKey })) body.set(key, value);
    if (file) body.set('name', file);
    let response: Response;
    try {
      response = await fetchBuffered(`${this.baseUrl}/api`, {
        method: 'POST',
        body,
        timeoutMs,
        maxBytes: MAX_BYTES,
        // Never carry the key to wherever a redirect points.
        redirect: 'manual',
      });
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new SabnzbdError('SABnzbd sent more than Offbeat accepts');
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw Object.assign(new SabnzbdError(`SABnzbd did not respond within ${Math.round(timeoutMs / 1000)} seconds at ${where}`), { maybeTaken: !!file });
      }
      throw new SabnzbdError(`Could not connect to SABnzbd at ${where}. Check the address, and that Offbeat can reach it.`);
    }
    const text = await response.text();
    if (/hostname verification/i.test(text)) {
      throw new SabnzbdError(
        `SABnzbd refused the name ${new URL(this.baseUrl).hostname}. Add it to host_whitelist in SABnzbd under Config, Special.`,
      );
    }
    if (/api key (incorrect|required)/i.test(text)) {
      throw new SabnzbdError('SABnzbd rejected the API key. Copy the API Key (not the NZB Key) from Config, General in SABnzbd.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new SabnzbdError("SABnzbd refused access. Check the API key, and External internet access in SABnzbd's Config, General.");
    }
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
      throw new SabnzbdError('No SABnzbd API at that address. If SABnzbd uses a URL base, include it.');
    }
    if (!response.ok) throw new SabnzbdError(`SABnzbd returned an error (HTTP ${response.status}). Check its log.`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const refused = z.object({ status: z.literal(false), error: z.string() }).safeParse(json);
    if (refused.success) throw new SabnzbdError(`SABnzbd said: ${refused.data.error}`);
    const parsed = schema.safeParse(json);
    if (json === undefined || !parsed.success) {
      throw new SabnzbdError("That address answered, but not like SABnzbd's API. Check the port and any URL base.");
    }
    return parsed.data;
  }
}

function queueState(raw: string, progress: number, queuePaused: boolean): JobState {
  const status = raw.toLowerCase();
  if (status === 'paused') return 'paused';
  if (status === 'downloading' || status === 'fetching') {
    // SABnzbd calls everything in a running queue "Downloading", including jobs still waiting their turn.
    return progress > 0 ? 'downloading' : 'queued';
  }
  return queuePaused ? 'paused' : 'queued';
}
