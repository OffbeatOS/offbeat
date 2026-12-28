import type { FoundRelease } from '@offbeat/shared';
import Bottleneck from 'bottleneck';
import type { ReleaseFile } from './release-file.js';

/** A call to a download client that failed, with a message written for the person configuring it. */
export class DownloadClientError extends Error {
  /** It stopped answering while taking a release, so it may have it after all. */
  maybeTaken = false;
}

/** The client answered, but would not take this one release. Others may still work. */
export class DownloadRefused extends DownloadClientError {}

/** `stalled`: a torrent that gets nothing, because nobody shares it right now or the client stopped it (see `error`). */
export type JobState = 'queued' | 'downloading' | 'stalled' | 'paused' | 'processing' | 'completed' | 'failed';

export interface DownloadJob {
  id: string;
  state: JobState;
  /** 0 to 1 while it is in the queue, else null. */
  progress: number | null;
  /** `hh:mm:ss` or `d.hh:mm:ss`, while downloading. */
  timeLeft: string | null;
  error: string | null;
  /** Where the finished files are, as the client sees the path. */
  path: string | null;
  /** Torrents only: how much of it was given back so far. */
  sharing?: {
    ratio: number | null;
    /** How long it has been complete and shared. */
    seconds: number | null;
    /** When it came into the client, in milliseconds. */
    addedAt: number | null;
  };
}

/** What Offbeat needs from a program that downloads. Every call can throw a DownloadClientError. */
export interface DownloadClient {
  /**
   * The releases it can take. A client for torrents goes on sharing what it downloaded, so an
   * import leaves those files as they are; one for Usenet is done with them.
   */
  readonly protocol: FoundRelease['protocol'];
  /**
   * The categories set up there, or null when it takes any. Needs full access, so it also proves
   * the credentials work.
   */
  categories(): Promise<string[] | null>;
  /** What to look for a release by once it is sent, known beforehand. Throws DownloadRefused for a file it cannot use. */
  ticket(file: ReleaseFile, name: string): string;
  /** The jobs it has that fit a ticket. After a call that broke off, this tells whether it took the release. */
  sent(ticket: string, category: string): Promise<string[]>;
  /** Hands over a release, and answers with the id to follow it by. `ticket` is the one made for this file. */
  add(file: ReleaseFile, name: string, category: string, ticket?: string): Promise<string>;
  /** The given jobs, wherever they are now. Ones the client no longer has are left out. */
  jobs(ids: string[]): Promise<DownloadJob[]>;
  /** Takes out a job that is still there, a shared torrent too, and deletes what it downloaded. */
  cancel(id: string): Promise<void>;
  /** Takes out a finished or failed job. Files of a finished one stay. Fine when it is gone already. */
  forget(id: string): Promise<void>;
}

/** Letters and digits only: clients replace other characters in names, each in its own way. */
export const plainName = (text: string) =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

const limiters = new Map<string, Bottleneck>();

/** One limiter per address, however many client objects are made for it. */
export function limiterFor(baseUrl: string): Bottleneck {
  let limiter = limiters.get(baseUrl);
  if (!limiter) {
    limiter = new Bottleneck({ maxConcurrent: 4, minTime: 20 });
    limiters.set(baseUrl, limiter);
  }
  return limiter;
}

/** `http(s)://host[:port][/base]`, from whatever was pasted. `endpoint` is the API's own path, which is left off. */
export function normalizeClientUrl(raw: string, example: string, endpoint: RegExp): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new DownloadClientError(`Enter a full address, for example ${example}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DownloadClientError('The address must start with http:// or https://');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(endpoint, '')}`;
}
