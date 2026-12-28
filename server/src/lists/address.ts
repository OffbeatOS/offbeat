import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { blockListOf, contains, normalizeAddress } from '../auth/network.js';
import { ResponseTooLarge, fetchBuffered } from '../integrations/http.js';
import { USER_AGENT } from '../version.js';

/** Something a person can do something about. Never holds the address, or anything that came from it. */
export class ListProblem extends Error {}

/** Cloud metadata services are on link-local addresses. A list never is. */
const FORBIDDEN = blockListOf(['169.254.0.0/16', 'fe80::/10', 'fd00:ec2::254/128', '0.0.0.0/8']);
const FORBIDDEN_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

type Resolve = (host: string) => Promise<{ address: string }[]>;

/** Checks an address before it is asked for anything. Ones on the local network are fine: people host lists there. */
export async function checkAddress(text: string, resolve: Resolve = (host) => lookup(host, { all: true })): Promise<URL> {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ListProblem('Use a full address, like https://example.com/artists.txt');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ListProblem('Use an http or https address');
  if (url.username || url.password) throw new ListProblem('Offbeat cannot sign in to an address. Leave the name and password out.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const addresses = isIP(host) ? [{ address: host }] : await resolve(host).catch(() => null);
  if (!addresses?.length) throw new ListProblem('Could not find that server. Check the address.');
  if (FORBIDDEN_HOSTS.has(host) || addresses.some(({ address }) => contains(FORBIDDEN, normalizeAddress(address)))) {
    throw new ListProblem('Offbeat does not read lists from that address');
  }
  return url;
}

/** Reads a list from an address somebody entered: text or JSON, not large, and only over http or https at every step. */
export async function fetchList(text: string, { timeoutMs = 10_000, resolve }: { timeoutMs?: number; resolve?: Resolve } = {}): Promise<string> {
  let url = await checkAddress(text, resolve);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetchBuffered(url.href, {
        redirect: 'manual',
        timeoutMs,
        maxBytes: MAX_BYTES,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/plain, application/json, text/csv' },
      });
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new ListProblem('That list is too large. Offbeat reads up to 1 MB.');
      throw new ListProblem('Could not read that address. Check that Offbeat can reach it.');
    }
    if (response.status >= 300 && response.status < 400) {
      const next = locationOf(response, url);
      if (!next || (url.protocol === 'https:' && next.protocol !== 'https:')) throw new ListProblem('That address leads somewhere Offbeat does not follow');
      url = await checkAddress(next.href, resolve);
      continue;
    }
    if (!response.ok) throw new ListProblem(`That address answered with an error (HTTP ${response.status})`);
    const type = (response.headers.get('content-type') ?? 'text/plain').split(';')[0]!.trim().toLowerCase();
    if (type === 'text/html' || !/^(text\/.+|application\/(json|octet-stream|csv|.+\+json))$/.test(type)) {
      throw new ListProblem('That address is not a plain list. Use one that gives text or JSON, not a web page.');
    }
    return response.text();
  }
  throw new ListProblem('That address redirects too many times');
}

function locationOf(response: Response, from: URL): URL | null {
  const location = response.headers.get('location');
  try {
    return location ? new URL(location, from) : null;
  } catch {
    return null;
  }
}
