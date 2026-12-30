import { ResponseTooLarge, fetchBuffered } from '../integrations/http.js';

/**
 * Public artwork hosts Offbeat may fetch from on the browser's behalf. Anything
 * else is refused, so the image proxy cannot be used to reach arbitrary URLs.
 */
const ARCHIVE_HOSTS = ['coverartarchive.org', 'archive.org'];
const ALLOWED_HOSTS = [...ARCHIVE_HOSTS, 'cdn-images.dzcdn.net', 'cdns-images.dzcdn.net', 'e-cdns-images.dzcdn.net'];
const isOn = (hosts: string[], host: string) => hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));

/** Deezer's terms allow no copies of its images, so only the archive's may be saved. */
export const mayBeKept = (url: string): boolean => isOn(ARCHIVE_HOSTS, new URL(url).hostname.toLowerCase());

export function isAllowedImageUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    return false;
  }
  return isOn(ALLOWED_HOSTS, url.hostname.toLowerCase());
}

export interface FetchedImage {
  body: Buffer;
  contentType: string;
}

const MAX_REDIRECTS = 3;

/**
 * Fetches an allowlisted image, following redirects only while every hop stays
 * on the allowlist (Cover Art Archive redirects to archive.org mirrors).
 * Returns null for anything missing, oversized, or not an image, and throws when the host is in
 * trouble or does not answer, since it may have the image after all.
 */
export async function fetchAllowedImage(
  url: string,
  { timeoutMs = 8000, maxBytes = 10 * 1024 * 1024 } = {},
): Promise<FetchedImage | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedImageUrl(current)) return null;
    let response: Response;
    try {
      response = await fetchBuffered(current, { redirect: 'manual', timeoutMs, maxBytes, headers: { Accept: 'image/*' } });
    } catch (error) {
      if (error instanceof ResponseTooLarge) return null;
      throw error;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return null;
      current = new URL(location, current).toString();
      continue;
    }
    if (response.status >= 500 || response.status === 429) throw new Error(`${new URL(current).hostname} answered with HTTP ${response.status}`);
    if (!response.ok) return null;
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length === 0) return null;
    return { body, contentType: response.headers.get('content-type') ?? '' };
  }
  return null;
}
