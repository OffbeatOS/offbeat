import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { access, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { within } from './artist-info.js';
import { imageVersion } from './library.js';
import { fetchAllowedImage, mayBeKept } from './remote-image.js';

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
  /** From a source that allows no copies: shown, and kept nowhere. */
  passing?: boolean;
}

/**
 * Says that the folder holds only what may be kept. Offbeat up to 0.5.0-beta.4 also kept images
 * from Deezer, and an album's cover does not say where it came from, so a folder without this is emptied once.
 */
const MARKER = '.kept-sources-only';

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
 * and cached under `config/cache/images`, except images from Deezer, whose
 * terms allow no copies: those are fetched each time. The cache is capped: when it grows
 * past `maxBytes` the least recently used images are evicted. Last use is
 * recorded as the file's modified time, so the order survives restarts.
 */
export class ArtworkCache {
  private readonly inFlight = new Map<string, Promise<Artwork | null>>();
  /** Until when each album is not asked about. */
  private readonly misses = new Map<string, number>();
  /** The same for Cover Art Archive alone, while another source does have the cover. */
  private readonly archiveMisses = new Map<string, number>();
  /** Albums Cover Art Archive is being asked about. */
  private readonly archiving = new Map<string, Promise<{ artwork: Artwork | null; trouble: boolean }>>();
  private index: Map<string, Entry> | null = null;
  private total = 0;
  private loading: Promise<Map<string, Entry>> | null = null;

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
   * An album's cover from Cover Art Archive, or from elsewhere when that has none or is slow. Only
   * the archive's is kept, so it is the one shown once it has arrived. Null when there is none for now.
   */
  async album(releaseGroupMbid: string): Promise<Artwork | null> {
    const name = `album-${releaseGroupMbid}`;
    if (Date.now() < (this.misses.get(name) ?? 0)) return null;
    const cached = await this.read(name);
    if (cached) return cached;
    return this.once(name, async () => {
      const archive = this.fromArchive(releaseGroupMbid);
      const early = await within(this.headStartMs, archive);
      if (early?.artwork) return early.artwork;
      let trouble = false;
      const other = await this.fromElsewhere(releaseGroupMbid).catch((error: unknown) => {
        trouble = true;
        this.log.info({ err: error, album: releaseGroupMbid }, 'Could not get a cover from Deezer');
        return null;
      });
      if (other) return other;
      const late = await archive;
      if (!late.artwork) this.misses.set(name, Date.now() + (trouble || late.trouble ? TROUBLE_TTL_MS : MISS_TTL_MS));
      return late.artwork;
    });
  }

  private async fromElsewhere(releaseGroupMbid: string): Promise<Artwork | null> {
    const url = await this.elsewhere(releaseGroupMbid);
    return url ? this.fetchImage(url) : null;
  }

  /** Asks Cover Art Archive for a cover and keeps it, however long that takes. Never rejects. */
  private fromArchive(releaseGroupMbid: string): Promise<{ artwork: Artwork | null; trouble: boolean }> {
    const name = `album-${releaseGroupMbid}`;
    if (Date.now() < (this.archiveMisses.get(name) ?? 0)) return Promise.resolve({ artwork: null, trouble: false });
    let pending = this.archiving.get(name);
    if (!pending) {
      const ask = async () => {
        try {
          const artwork = await this.fetchImage(`https://coverartarchive.org/release-group/${releaseGroupMbid}/front-250`);
          if (artwork) await this.store(name, artwork);
          else this.archiveMisses.set(name, Date.now() + MISS_TTL_MS);
          return { artwork, trouble: false };
        } catch (error) {
          this.archiveMisses.set(name, Date.now() + TROUBLE_TTL_MS);
          this.log.info({ err: error, album: releaseGroupMbid }, 'Could not get a cover from Cover Art Archive');
          return { artwork: null, trouble: true };
        }
      };
      pending = ask().finally(() => this.archiving.delete(name));
      this.archiving.set(name, pending);
    }
    return pending;
  }

  /**
   * Starts fetching covers for a page the browser is about to show, so they
   * are cached (or on their way) by the time it asks. Browsers fetch only a
   * few images at a time over plain HTTP, and each cold cover can take
   * seconds, so waiting for the browser to ask one by one adds up. Of covers
   * that may not be kept, only the address is looked up.
   */
  warmAlbums(releaseGroupMbids: string[]): void {
    const queue = releaseGroupMbids.slice(0, WARM_LIMIT);
    const warm = async (mbid: string) => {
      const name = `album-${mbid}`;
      if (Date.now() < (this.misses.get(name) ?? 0) || (await this.loadIndex()).has(name)) return;
      const archive = this.fromArchive(mbid);
      if ((await within(this.headStartMs, archive))?.artwork) return;
      if (!(await this.elsewhere(mbid).catch(() => null))) await archive;
    };
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await warm(next).catch(() => undefined);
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
    return (await this.read(name)) ?? this.once(name, async () => {
      const artwork = await produce();
      if (artwork && !artwork.passing) await this.store(name, artwork);
      return artwork;
    });
  }

  /** Everybody who asks for the same thing at the same time shares one answer. */
  private once(name: string, produce: () => Promise<Artwork | null>): Promise<Artwork | null> {
    let pending = this.inFlight.get(name);
    if (!pending) {
      pending = produce().finally(() => this.inFlight.delete(name));
      this.inFlight.set(name, pending);
    }
    return pending;
  }

  /** Null when there is no such image. Throws when that is not certain. */
  private async fetchImage(url: string): Promise<Artwork | null> {
    const isArchive = new URL(url).hostname === 'coverartarchive.org';
    const image = await fetchAllowedImage(url, { maxBytes: MAX_IMAGE_BYTES, ...(isArchive ? { timeoutMs: ARCHIVE_TIMEOUT_MS } : {}) });
    if (!image || !accept(image)) return null;
    return mayBeKept(url) ? image : { ...image, passing: true };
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
    this.loading ??= this.readIndex().finally(() => (this.loading = null));
    return this.loading;
  }

  private async readIndex(): Promise<Map<string, Entry>> {
    const index = new Map<string, Entry>();
    let total = 0;
    await this.emptyOnce();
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
    this.index = index;
    this.total = total;
    await this.evict();
    return index;
  }

  /** Removes what an earlier version kept, see MARKER. */
  private async emptyOnce() {
    const marker = path.join(this.dir, MARKER);
    if (await access(marker).then(() => true, () => false)) return;
    try {
      await mkdir(this.dir, { recursive: true });
      const old = (await readdir(this.dir, { withFileTypes: true })).filter((entry) => entry.isFile());
      for (const { name } of old) await unlink(path.join(this.dir, name));
      await writeFile(marker, '');
      if (old.length) this.log.info({ images: old.length }, 'Emptied the image cache once: it could hold images from Deezer, which are no longer kept');
    } catch (error) {
      this.log.warn({ err: error }, 'Could not empty the image cache');
    }
  }
}

function accept(image: Artwork): boolean {
  image.contentType = image.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return image.contentType in EXTENSIONS && image.body.length > 0 && image.body.length <= MAX_IMAGE_BYTES;
}
