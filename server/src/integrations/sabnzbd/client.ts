import { z } from 'zod';
import { ResponseTooLarge, fetchBuffered } from '../http.js';

/** A SABnzbd call that failed, with a message written for the person configuring it. */
export class SabnzbdError extends Error {}

/** SABnzbd answered, but would not take this one release. Others may still work. */
export class SabnzbdRefused extends SabnzbdError {}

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

export type SabnzbdState = 'queued' | 'downloading' | 'paused' | 'processing' | 'completed' | 'failed';

export interface SabnzbdJob {
  id: string;
  state: SabnzbdState;
  /** 0 to 1 while it is in the queue, else null. */
  progress: number | null;
  /** `hh:mm:ss` or `d.hh:mm:ss`, while downloading. */
  timeLeft: string | null;
  error: string | null;
  /** Where SABnzbd put the finished files, as SABnzbd sees the path. */
  path: string | null;
}

export interface SabnzbdClientOptions {
  url: string;
  apiKey: string;
  timeoutMs?: number;
}

/** `http(s)://host[:port][/base]`, from whatever was pasted. */
export function normalizeSabnzbdUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SabnzbdError('Enter a full address, for example http://sabnzbd:8080');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SabnzbdError('The address must start with http:// or https://');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/api$/i, '')}`;
}

/** SABnzbd: takes NZB files, and says how their downloads are doing. */
export class SabnzbdClient {
  readonly baseUrl: string;

  constructor(private readonly options: SabnzbdClientOptions) {
    this.baseUrl = normalizeSabnzbdUrl(options.url);
  }

  /** The categories set up there. Needs the full API key, so it also proves the key works. */
  async categories(): Promise<string[]> {
    return (await this.call({ mode: 'get_cats' }, z.object({ categories: z.array(z.string()) }))).categories;
  }

  /** Hands over an NZB file, and answers with the id SABnzbd gave the job. */
  async add(nzb: Uint8Array<ArrayBuffer>, name: string, category: string): Promise<string> {
    const file = new File([nzb], `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.nzb`, { type: 'application/x-nzb' });
    const { nzo_ids } = await this.call(
      { mode: 'addfile', nzbname: name, cat: category },
      z.object({ nzo_ids: z.array(z.string()).nullish() }),
      { file, timeoutMs: this.options.timeoutMs ?? ADD_TIMEOUT_MS },
    );
    if (!nzo_ids?.[0]) {
      throw new SabnzbdRefused('SABnzbd did not take this download. It may be a duplicate or a damaged file; its log says which.');
    }
    return nzo_ids[0];
  }

  /** The given jobs, wherever they are now. Ones SABnzbd no longer has are left out. */
  async jobs(ids: string[]): Promise<SabnzbdJob[]> {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const which = { nzo_ids: ids.join(','), limit: String(Math.max(200, ids.length)) };
    // The queue first: a job that moves on between the two calls is then still seen, in the history.
    const { queue } = await this.call({ mode: 'queue', ...which }, queueSchema);
    const { history } = await this.call({ mode: 'history', ...which }, historySchema);
    const jobs = new Map<string, SabnzbdJob>();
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

  /** Stops a download that is still in the queue, and deletes what it had so far. */
  async remove(id: string): Promise<void> {
    await this.call({ mode: 'queue', name: 'delete', value: id, del_files: '1' }, z.unknown());
  }

  /** Clears a job from the history once its files are in the library. */
  async forget(id: string): Promise<void> {
    await this.call({ mode: 'history', name: 'delete', value: id }, z.unknown());
  }

  private async call<T extends z.ZodType>(
    params: Record<string, string>,
    schema: T,
    { file, timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS }: { file?: File; timeoutMs?: number } = {},
  ): Promise<z.infer<T>> {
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
        throw new SabnzbdError(`SABnzbd did not respond within ${Math.round(timeoutMs / 1000)} seconds at ${where}`);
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

function queueState(raw: string, progress: number, queuePaused: boolean): SabnzbdState {
  const status = raw.toLowerCase();
  if (status === 'paused') return 'paused';
  if (status === 'downloading' || status === 'fetching') {
    // SABnzbd calls everything in a running queue "Downloading", including jobs still waiting their turn.
    return progress > 0 ? 'downloading' : 'queued';
  }
  return queuePaused ? 'paused' : 'queued';
}
