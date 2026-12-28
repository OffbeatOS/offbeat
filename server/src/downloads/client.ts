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

export type JobState = 'queued' | 'downloading' | 'paused' | 'processing' | 'completed' | 'failed';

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
}

/** What Offbeat needs from a program that downloads. Every call can throw a DownloadClientError. */
export interface DownloadClient {
  /** The releases it can take. */
  readonly protocol: FoundRelease['protocol'];
  /**
   * What an import may do with finished files. `copy` is for clients that go on sharing them
   * (torrents): those files must stay where they are.
   */
  readonly finishedFiles: 'move' | 'copy';
  /** The categories set up there. Needs full access, so it also proves the credentials work. */
  categories(): Promise<string[]>;
  /** Hands over a release, and answers with the id to follow it by. */
  add(file: ReleaseFile, name: string, category: string): Promise<string>;
  /** The given jobs, wherever they are now. Ones the client no longer has are left out. */
  jobs(ids: string[]): Promise<DownloadJob[]>;
  /** Stops a download that is still going, and deletes what it had so far. */
  cancel(id: string): Promise<void>;
  /** Clears a finished or failed job from the history. Files of a finished one stay. Fine when it is gone already. */
  forget(id: string): Promise<void>;
}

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
