import { createHash } from 'node:crypto';
import { DownloadClientError, DownloadRefused, limiterFor } from '../downloads/client.js';
import type { ReleaseFile } from '../downloads/release-file.js';
import { BadTorrent, torrentIds } from '../downloads/torrent-file.js';
import { ResponseTooLarge, fetchBuffered } from './http.js';

/** A call to a torrent client that failed, with a message written for the person configuring it. */
export class TorrentClientError extends DownloadClientError {}

const DEFAULT_TIMEOUT_MS = 8000;
/** Taking in a torrent is slower than answering a question. */
const ADD_TIMEOUT_MS = 30_000;
const MAX_BYTES = 10 * 1024 * 1024;
/** Clients shut out an address after a few wrong logins, so a refused one is not tried again this soon. */
const LOGIN_PAUSE_MS = 5 * 60_000;

/** A login that outlives the client object, which is made anew for every poll. */
export interface Session {
  /** What proves the login: a cookie, or a session id. */
  token: string | null;
  refused: { message: string; at: number } | null;
}
const sessions = new Map<string, Session>();

/** The session for this address and login. A changed password gets a new one. */
export function sessionFor(...login: string[]): Session {
  const key = createHash('sha256').update(JSON.stringify(login)).digest('hex');
  let session = sessions.get(key);
  if (!session) sessions.set(key, (session = { token: null, refused: null }));
  return session;
}

/** Throws the answer to the last login while it is too soon for another. */
export function mayLogIn(session: Session): void {
  if (session.refused && Date.now() - session.refused.at < LOGIN_PAUSE_MS) throw new TorrentClientError(session.refused.message);
}

export function loginRefused(session: Session, message: string): TorrentClientError {
  session.token = null;
  session.refused = { message, at: Date.now() };
  return new TorrentClientError(message);
}

export const cookiesOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0]!)
    .join('; ');

export interface Ask {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | FormData | URLSearchParams;
  timeoutMs?: number;
  /** This request hands over a release: when it breaks off, the client may have it after all. */
  sending?: boolean;
}

/** One request to a torrent client, paced, with an end to it, and with trouble in plain words. */
export function ask(program: string, baseUrl: string, path: string, { sending = false, timeoutMs, ...init }: Ask): Promise<Response> {
  const limit = timeoutMs ?? (sending ? ADD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const { host } = new URL(baseUrl);
  return limiterFor(baseUrl).schedule(async () => {
    try {
      // Redirects are not followed: they would carry the login to wherever they point.
      return await fetchBuffered(`${baseUrl}${path}`, { ...init, timeoutMs: limit, maxBytes: MAX_BYTES, redirect: 'manual' });
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new TorrentClientError(`${program} sent more than Offbeat accepts`);
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      const message = timedOut
        ? `${program} did not respond within ${Math.round(limit / 1000)} seconds at ${host}`
        : `Could not connect to ${program} at ${host}. Check the address, and that Offbeat can reach it.`;
      throw Object.assign(new TorrentClientError(message), { maybeTaken: sending });
    }
  });
}

/** The ids of a torrent, or a refusal in the client's name. */
export function idsOf(program: string, file: ReleaseFile): string[] {
  if (file.kind === 'nzb') throw new DownloadRefused(`${program} only downloads torrents`);
  try {
    return torrentIds(file);
  } catch (error) {
    if (error instanceof BadTorrent) throw new DownloadRefused(`${error.message}, so ${program} cannot download it.`);
    throw error;
  }
}

/** Seconds as `hh:mm:ss`, or null when a client has no idea. */
export function clock(seconds: number | null | undefined): string | null {
  // A hundred days is how clients write "never".
  if (seconds === null || seconds === undefined || seconds < 0 || seconds >= 8_640_000) return null;
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return `${two(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}`;
}

/** A client's folder and a name in it, written the way that folder is. Null for a name that leads elsewhere: whoever made the torrent chose it. */
export function join(folder: string, name: string): string | null {
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) return null;
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${separator}${name}`;
}
