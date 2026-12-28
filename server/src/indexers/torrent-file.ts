import type { ReleaseFile } from '../downloads/release-file.js';
import { unsafeUrl } from '../notifications/channels.js';
import { IndexerError, type IndexerPost } from './source.js';

const MAX_REDIRECTS = 5;
const MAX_MAGNET = 20_000;

/** What an address led to: an answer, or a magnet link, which many sites send visitors on to. */
export type Fetched = { response: Response } | { magnet: string };

const startsMagnet = (address: string) => /^magnet:/i.test(address);

/**
 * Fetches a file an indexer points to, which can be on another server than the indexer. `failed`
 * makes the error for an address that must not be used, or that never ends.
 */
export async function follow(address: string, trustedOrigin: string, fetch: (url: string) => Promise<Response>, failed: (why: 'unsafe' | 'endless') => IndexerError): Promise<Fetched> {
  let next = address;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (startsMagnet(next)) return { magnet: next };
    // The indexer chose this address, so it must not lead Offbeat to a cloud metadata service.
    const known = URL.canParse(next) && new URL(next).origin === trustedOrigin;
    if (!known && (await unsafeUrl(next))) throw failed('unsafe');
    const response = await fetch(next);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return { response };
    if (!startsMagnet(location) && !URL.canParse(location, next)) return { response };
    next = startsMagnet(location) ? location : new URL(location, next).href;
  }
  throw failed('endless');
}

/** A magnet link fit to hand on, or null when it does not name a torrent. */
export function cleanMagnet(text: string): string | null {
  const uri = text.trim().replace(/\s+/g, '%20');
  if (uri.length > MAX_MAGNET || !/^magnet:\?/i.test(uri)) return null;
  const topics = new URLSearchParams(uri.slice(uri.indexOf('?') + 1)).entries();
  const named = [...topics].some(([key, value]) => /^xt(\.\d+)?$/i.test(key) && /^urn:(btih:([0-9a-f]{40}|[a-z2-7]{32})|btmh:1220[0-9a-f]{64})$/i.test(value));
  return named ? uri : null;
}

/** Whether this is a torrent file: a bencoded dictionary with an info dictionary in it. */
export const isTorrent = (content: Uint8Array): boolean => content[0] === 0x64 && Buffer.from(content.buffer, content.byteOffset, content.byteLength).includes('4:infod');

/**
 * The torrent of a post: its .torrent file when there is one, which knows more than a magnet
 * link, and else the magnet link. `get` fetches an address and throws when it is refused.
 */
export async function torrentFile(
  { downloadUrl, magnetUrl }: Pick<IndexerPost, 'downloadUrl' | 'magnetUrl'>,
  get: (address: string) => Promise<{ content: Uint8Array<ArrayBuffer> } | { magnet: string }>,
  failed: (why: 'none' | 'not a torrent') => IndexerError,
): Promise<ReleaseFile> {
  let failure: IndexerError | null = null;
  for (const address of [downloadUrl, magnetUrl]) {
    if (!address) continue;
    try {
      const got = await get(address);
      if ('content' in got) {
        if (isTorrent(got.content)) return { kind: 'torrent', content: got.content };
      } else {
        const uri = cleanMagnet(got.magnet);
        if (uri) return { kind: 'magnet', uri };
      }
      failure ??= failed('not a torrent');
    } catch (error) {
      if (!(error instanceof IndexerError)) throw error;
      failure ??= error;
    }
  }
  throw failure ?? failed('none');
}
