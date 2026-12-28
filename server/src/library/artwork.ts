import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { within } from './artist-info.js';
import { imageVersion } from './library.js';
import { fetchAllowedImage } from './remote-image.js';

/** Raster formats only: SVG can carry script and is never served from Offbeat's origin. */
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** How long an album with no cover anywhere is not asked about again. */
const MISS_TTL_MS = 60 * 60 * 1000;
/** The same when a source did not answer, and so may have it after all. */
const TROUBLE_TTL_MS = 30 * 1000;
/** Cover Art Archive hands requests on to archive.org, and each step can take many seconds. */
const ARCHIVE_TIMEOUT_MS = 30_000;
/** How long Cover Art Archive has before another source is asked as well. */
const HEAD_START_MS = 800;
/** Covers fetched at once when warming a page, to be gentle with Cover Art Archive. */
const WARM_CONCURRENCY = 8;
/** At most this many covers warmed per page. */
const WARM_LIMIT = 60;

export const DEFAULT_CACHE_BYTES = 512 * 1024 * 1024;

export interface Artwork {
  body: Buffer;
  contentType: string;
}

interface ArtworkSource {
  id: number;
  imageUrl: string | null;
}

interface Entry {
  file: string;
  size: number;
  lastUsed: number;
}

/**
 * Public artwork fetched server side, so browsers only ever talk to Offbeat,
 * and cached under `config/cache/images`. The cache is capped: when it grows
 * past `maxBytes` the least recently used images are evicted. Last use is
 * recorded as the file's modified time, so the order survives restarts.
 */
export class ArtworkCache {
  private readonly inFlight = new Map<string, Promise<Artwork | null>>();
  /** Until when each album is not asked about. */
  private readonly misses = new Map<string, number>();
  private index: Map<string, Entry> | null = null;
  private total = 0;

  constructor(
    private readonly dir: string,
    private readonly log: FastifyBaseLogger,
    private readonly maxBytes = DEFAULT_CACHE_BYTES,
    /** Where else an album's cover is, for when Cover Art Archive is slow or has none. */
    private readonly elsewhere: (releaseGroupMbid: string) => Promise<string | null> = async () => null,
    private readonly headStartMs = HEAD_START_MS,
  ) {}

  /** The photo of an artist in the library. */
  artist(source: ArtworkSource): Promise<Artwork | null> {
    const { id, imageUrl } = source;
    const version = imageVersion(source);
    if (!version || !imageUrl) return Promise.resolve(null);
    return this.get(`artist-${id}-${version}`, async () => {
      const artwork = await this.fetchRemote(imageUrl);
      if (artwork) await this.removeByPrefix(`artist-${id}-`, `artist-${id}-${version}`);
      return artwork;
    });
  }

  /**
   * An album's cover from Cover Art Archive, or from elsewhere when that has none or is slow. When
   * the archive answers late, its cover replaces the other one. Null when there is none for now.
   */
  async album(releaseGroupMbid: string): Promise<Artwork | null> {
    const name = `album-${releaseGroupMbid}`;
    if (Date.now() < (this.misses.get(name) ?? 0)) return null;
    let trouble = false;
    const attempt = async (source: string, url: string | null | Promise<string | null>) => {
      try {
        const address = await url;
        return address ? await this.fetchImage(address) : null;
      } catch (error) {
        trouble = true;
        this.log.info({ err: error, album: releaseGroupMbid }, `Could not get a cover from ${source}`);
        return null;
      }
    };
    const artwork = await this.get(name, async () => {
      const archive = attempt('Cover Art Archive', `https://coverartarchive.org/release-group/${releaseGroupMbid}/front-250`);
      const early = await within(this.headStartMs, archive);
      if (early) return early;
      const other = await attempt('Deezer', this.elsewhere(releaseGroupMbid));
      if (!other) return archive;
      void archive.then((late) => late && this.store(name, late)).catch(() => undefined);
      return other;
    });
    if (artwork) this.misses.delete(name);
    else this.misses.set(name, Date.now() + (trouble ? TROUBLE_TTL_MS : MISS_TTL_MS));
    return artwork;
  }

  /**
   * Starts fetching covers for a page the browser is about to show, so they
   * are cached (or on their way) by the time it asks. Browsers fetch only a
   * few images at a time over plain HTTP, and each cold cover can take
   * seconds, so waiting for the browser to ask one by one adds up.
   */
  warmAlbums(releaseGroupMbids: string[]): void {
    const queue = releaseGroupMbids.slice(0, WARM_LIMIT);
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await this.album(next).catch(() => null);
    };
    for (let i = 0; i < WARM_CONCURRENCY; i++) void worker();
  }

  /** Artwork from an allowlisted public host. The caller must have verified the URL's signature. */
  remote(url: string): Promise<Artwork | null> {
    const name = `remote-${createHash('sha256').update(url).digest('hex').slice(0, 32)}`;
    return this.get(name, () => this.fetchRemote(url));
  }

  /** Current cache size in bytes, for tests and diagnostics. */
  async size(): Promise<number> {
    await this.loadIndex();
    return this.total;
  }

  private async get(name: string, produce: () => Promise<Artwork | null>): Promise<Artwork | null> {
    const cached = await this.read(name);
    if (cached) return cached;

    let pending = this.inFlight.get(name);
    if (!pending) {
      pending = produce()
        .then(async (artwork) => {
          if (artwork) await this.store(name, artwork);
          return artwork;
        })
        .finally(() => this.inFlight.delete(name));
      this.inFlight.set(name, pending);
    }
    return pending;
  }

  /** Null when there is no such image. Throws when that is not certain. */
  private async fetchImage(url: string): Promise<Artwork | null> {
    const isArchive = new URL(url).hostname === 'coverartarchive.org';
    const image = await fetchAllowedImage(url, { maxBytes: MAX_IMAGE_BYTES, ...(isArchive ? { timeoutMs: ARCHIVE_TIMEOUT_MS } : {}) });
    return image && accept(image) ? image : null;
  }

  private async fetchRemote(url: string): Promise<Artwork | null> {
    try {
      return await this.fetchImage(url);
    } catch (error) {
      this.log.debug({ err: error, url }, 'Remote artwork fetch failed');
      return null;
    }
  }

  private async read(name: string): Promise<Artwork | null> {
    const index = await this.loadIndex();
    const entry = index.get(name);
    if (!entry) return null;
    try {
      const body = await readFile(path.join(this.dir, entry.file));
      this.touch(entry);
      const ext = entry.file.slice(entry.file.lastIndexOf('.') + 1);
      const contentType = Object.entries(EXTENSIONS).find(([, e]) => e === ext)?.[0] ?? 'image/jpeg';
      return { body, contentType };
    } catch {
      this.forget(name);
      return null;
    }
  }

  private async store(name: string, artwork: Artwork) {
    const index = await this.loadIndex();
    await mkdir(this.dir, { recursive: true });
    const file = `${name}.${EXTENSIONS[artwork.contentType]}`;
    const full = path.join(this.dir, file);
    // Write then rename, so a crash never leaves a half-written image behind.
    await writeFile(`${full}.tmp`, artwork.body);
    await rename(`${full}.tmp`, full);
    this.forget(name);
    index.set(name, { file, size: artwork.body.length, lastUsed: Date.now() });
    this.total += artwork.body.length;
    await this.evict();
  }

  private async evict() {
    if (this.total <= this.maxBytes || !this.index) return;
    const oldestFirst = [...this.index.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [name, entry] of oldestFirst) {
      if (this.total <= this.maxBytes) break;
      this.forget(name);
      await unlink(path.join(this.dir, entry.file)).catch(() => undefined);
    }
    this.log.debug({ bytes: this.total }, 'Artwork cache trimmed');
  }

  private async removeByPrefix(prefix: string, keep: string) {
    const index = await this.loadIndex();
    for (const [name, entry] of [...index.entries()]) {
      if (name.startsWith(prefix) && name !== keep) {
        this.forget(name);
        await unlink(path.join(this.dir, entry.file)).catch(() => undefined);
      }
    }
  }

  private touch(entry: Entry) {
    entry.lastUsed = Date.now();
    const now = new Date(entry.lastUsed);
    utimes(path.join(this.dir, entry.file), now, now).catch(() => undefined);
  }

  private forget(name: string) {
    const entry = this.index?.get(name);
    if (entry) {
      this.total -= entry.size;
      this.index?.delete(name);
    }
  }

  /** Builds the in-memory index from disk once, clearing leftovers from interrupted writes. */
  private async loadIndex(): Promise<Map<string, Entry>> {
    if (this.index) return this.index;
    const index = new Map<string, Entry>();
    let total = 0;
    const files = await readdir(this.dir).catch(() => [] as string[]);
    for (const file of files) {
      const full = path.join(this.dir, file);
      if (file.endsWith('.tmp')) {
        await unlink(full).catch(() => undefined);
        continue;
      }
      const dot = file.lastIndexOf('.');
      if (dot <= 0) continue;
      const info = await stat(full).catch(() => null);
      if (!info?.isFile()) continue;
      index.set(file.slice(0, dot), { file, size: info.size, lastUsed: info.mtimeMs });
      total += info.size;
    }
    // Another call may have finished first; keep whichever index exists.
    if (!this.index) {
      this.index = index;
      this.total = total;
      await this.evict();
    }
    return this.index;
  }
}

function accept(image: Artwork): boolean {
  image.contentType = image.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return image.contentType in EXTENSIONS && image.body.length > 0 && image.body.length <= MAX_IMAGE_BYTES;
}
