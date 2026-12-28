import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type DownloadClient, DownloadClientError, type DownloadJob, DownloadRefused, type JobState, limiterFor, normalizeClientUrl } from '../../downloads/client.js';
import type { ReleaseFile } from '../../downloads/release-file.js';
import { ResponseTooLarge, fetchBuffered } from '../http.js';

/** An NZBGet call that failed, with a message written for the person configuring it. */
export class NzbgetError extends DownloadClientError {}

const DEFAULT_TIMEOUT_MS = 8000;
/** Taking in a large NZB is slower than answering a question. */
const ADD_TIMEOUT_MS = 30_000;
/** The whole history comes in one answer, a few kilobytes for each download. */
const MAX_BYTES = 32 * 1024 * 1024;
/** `editqueue` takes other parameters before this one. */
const OLDEST_VERSION = 18;
/** The setting that carries Offbeat's own id for a job. NZBGet's numbers start again when its queue is reset. */
const MARK = 'offbeat';

const itemSchema = z.object({
  NZBID: z.number(),
  Status: z.string(),
  DestDir: z.string().nullish(),
  /** Set when a script moved the files on. */
  FinalDir: z.string().nullish(),
  Parameters: z.array(z.object({ Name: z.string(), Value: z.coerce.string() })).nullish(),
});
const groupSchema = itemSchema.extend({ FileSizeMB: z.number().catch(0), RemainingSizeMB: z.number().catch(0) });
const statusSchema = z.object({ DownloadPaused: z.boolean().nullish(), DownloadRate: z.number().catch(0) });
const configSchema = z.array(z.object({ Name: z.string(), Value: z.coerce.string() }));

const mark = (item: z.infer<typeof itemSchema>) => item.Parameters?.find((p) => p.Name === MARK)?.Value;

export interface NzbgetClientOptions {
  url: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

export const normalizeNzbgetUrl = (raw: string) => normalizeClientUrl(raw, 'http://nzbget:6789', /\/(json|xml)rpc$/i);

/** NZBGet, over its JSON-RPC API. */
export class NzbgetClient implements DownloadClient {
  readonly protocol = 'usenet';
  readonly baseUrl: string;

  constructor(private readonly options: NzbgetClientOptions) {
    this.baseUrl = normalizeNzbgetUrl(options.url);
  }

  async categories(): Promise<string[]> {
    const version = await this.call('version', [], z.string());
    if (Number.parseInt(version, 10) < OLDEST_VERSION) {
      throw new NzbgetError(`This is NZBGet ${version}. Offbeat needs version ${OLDEST_VERSION} or newer.`);
    }
    const config = await this.call('config', [], configSchema);
    return config.filter((option) => /^category\d+\.name$/i.test(option.Name) && option.Value).map((option) => option.Value);
  }

  ticket(): string {
    return randomUUID();
  }

  async sent(ticket: string): Promise<string[]> {
    const found = [...(await this.groups()), ...(await this.history())].some((item) => mark(item) === ticket);
    return found ? [ticket] : [];
  }

  async add(release: ReleaseFile, name: string, category: string, id = this.ticket()): Promise<string> {
    if (release.kind !== 'nzb') throw new DownloadRefused('NZBGet only downloads from Usenet');
    const file = `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.nzb`;
    // Priority, to the top, paused, duplicate key and score. Offbeat sees to duplicates itself, so NZBGet
    // is told not to. AutoCategory (25.2 and newer) is left out: older versions would misread it.
    const params = [file, Buffer.from(release.content).toString('base64'), category, 0, false, false, '', 0, 'FORCE', [MARK, id]];
    const added = await this.call('append', params, z.number(), this.options.timeoutMs ?? ADD_TIMEOUT_MS);
    if (added <= 0) throw new DownloadRefused('NZBGet did not take this download. It may be a damaged file; its log says more.');
    return id;
  }

  async jobs(ids: string[]): Promise<DownloadJob[]> {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const jobs = new Map<string, DownloadJob>();
    // The queue first: a job that moves on between the two calls is then still seen, in the history.
    const status = await this.call('status', [], statusSchema);
    for (const group of await this.groups()) {
      const id = mark(group);
      if (!id || !wanted.has(id)) continue;
      const progress = group.FileSizeMB > 0 ? Math.min(1, Math.max(0, 1 - group.RemainingSizeMB / group.FileSizeMB)) : 0;
      const state = groupState(group.Status, status.DownloadPaused === true);
      const seconds = state === 'downloading' && status.DownloadRate > 0 ? (group.RemainingSizeMB * 1024 * 1024) / status.DownloadRate : null;
      jobs.set(id, { id, state, progress: state === 'processing' ? null : progress, timeLeft: clock(seconds), error: null, path: null });
    }
    if (ids.some((id) => !jobs.has(id))) {
      for (const item of await this.history()) {
        const id = mark(item);
        if (!id || !wanted.has(id) || jobs.has(id)) continue;
        const outcome = historyState(item.Status);
        // Taken out by a person, as when it is gone altogether.
        if (!outcome) continue;
        jobs.set(id, { id, ...outcome, progress: null, timeLeft: null, path: item.FinalDir || item.DestDir || null });
      }
    }
    return [...jobs.values()];
  }

  async cancel(id: string): Promise<void> {
    const group = (await this.groups()).find((item) => mark(item) === id);
    if (group) await this.edit('GroupFinalDelete', group.NZBID);
  }

  /** NZBGet itself deletes what is left of a download that failed to repair or unpack. */
  async forget(id: string): Promise<void> {
    const item = (await this.history()).find((entry) => mark(entry) === id);
    if (item) await this.edit('HistoryFinalDelete', item.NZBID);
  }

  private groups() {
    return this.call('listgroups', [0], z.array(groupSchema));
  }

  private history() {
    return this.call('history', [false], z.array(itemSchema));
  }

  private async edit(command: string, nzbId: number) {
    if (!(await this.call('editqueue', [command, '', [nzbId]], z.boolean()))) {
      throw new NzbgetError('NZBGet could not remove this download. Its log says why.');
    }
  }

  private call<T extends z.ZodType>(
    method: string,
    params: unknown[],
    schema: T,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  ): Promise<z.infer<T>> {
    return limiterFor(this.baseUrl).schedule(() => this.send(method, params, schema, timeoutMs));
  }

  private async send<T extends z.ZodType>(method: string, params: unknown[], schema: T, timeoutMs: number): Promise<z.infer<T>> {
    const where = new URL(this.baseUrl).host;
    let response: Response;
    try {
      response = await fetchBuffered(`${this.baseUrl}/jsonrpc`, {
        method: 'POST',
        body: JSON.stringify({ method, params, id: 1 }),
        headers: {
          'content-type': 'application/json',
          // In a header, never the address, so the password stays out of access logs.
          authorization: `Basic ${Buffer.from(`${this.options.username}:${this.options.password}`).toString('base64')}`,
        },
        timeoutMs,
        maxBytes: MAX_BYTES,
        // Never carry the password to wherever a redirect points.
        redirect: 'manual',
      });
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new NzbgetError('NZBGet sent more than Offbeat accepts. Shorten its history (KeepHistory).');
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw Object.assign(new NzbgetError(`NZBGet did not respond within ${Math.round(timeoutMs / 1000)} seconds at ${where}`), { maybeTaken: method === 'append' });
      }
      throw new NzbgetError(`Could not connect to NZBGet at ${where}. Check the address, and that Offbeat can reach it.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new NzbgetError('NZBGet refused the username or password. Use ControlUsername and ControlPassword from Settings, Security in NZBGet.');
    }
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
      throw new NzbgetError('No NZBGet API at that address. Check the port and any URL base.');
    }
    if (!response.ok) throw new NzbgetError(`NZBGet returned an error (HTTP ${response.status}). Check its log.`);
    let json: unknown;
    try {
      json = JSON.parse(await response.text());
    } catch {
      json = undefined;
    }
    const refused = z.object({ error: z.object({ message: z.string() }) }).safeParse(json);
    if (refused.success) {
      if (/access denied/i.test(refused.data.error.message)) {
        throw new NzbgetError('That NZBGet user may only add downloads. Use ControlUsername and ControlPassword from Settings, Security in NZBGet.');
      }
      throw new NzbgetError(`NZBGet said: ${refused.data.error.message}`);
    }
    const parsed = z.object({ result: schema }).safeParse(json);
    if (!parsed.success) throw new NzbgetError("That address answered, but not like NZBGet's API. Check the port and any URL base.");
    return (parsed.data as { result: z.infer<T> }).result;
  }
}

function groupState(status: string, queuePaused: boolean): JobState {
  switch (status) {
    case 'DOWNLOADING':
    case 'FETCHING':
      return 'downloading';
    case 'QUEUED':
      return queuePaused ? 'paused' : 'queued';
    case 'PAUSED':
      return 'paused';
    default:
      // The many steps of checking, repairing, and unpacking.
      return 'processing';
  }
}

const FAILURES: Record<string, string> = {
  PAR: 'It is damaged and could not be repaired',
  REPAIRABLE: 'It is damaged, and repairing is turned off in NZBGet',
  DAMAGED: 'It is damaged, and checking is turned off in NZBGet',
  UNPACK: 'It could not be unpacked',
  PASSWORD: 'It is protected with a password',
  SPACE: 'There is not enough disk space to unpack it',
  MOVE: 'NZBGet could not move the files to their folder',
  SCAN: 'The NZB file is damaged',
  BAD: 'It was marked as bad',
  HEALTH: 'Too much of it is missing from Usenet',
  DUPE: 'NZBGet skipped it as a duplicate',
  COPY: 'NZBGet skipped it as a duplicate',
  GOOD: 'NZBGet skipped it as a duplicate',
};

/** Null when a person deleted it. */
function historyState(status: string): { state: 'completed' | 'failed'; error: string | null } | null {
  const [total, detail = ''] = status.toUpperCase().split('/');
  if (total === 'DELETED' && detail === 'MANUAL') return null;
  // A script of the user's own that failed says nothing about the files.
  if (total === 'SUCCESS' || (total === 'WARNING' && detail === 'SCRIPT')) return { state: 'completed', error: null };
  return { state: 'failed', error: FAILURES[detail] ?? `NZBGet says ${status}` };
}

/** Seconds as `hh:mm:ss`. */
function clock(seconds: number | null): string | null {
  if (seconds === null) return null;
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return `${two(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}`;
}
