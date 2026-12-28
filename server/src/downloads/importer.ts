import type { ReleaseQuality } from '@offbeat/shared';
import { and, eq, gte } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { access } from 'node:fs/promises';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { musicAlbums, musicFiles } from '../db/schema.js';
import { MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import type { Metadata, MusicFileStore } from '../music/contracts.js';
import type { Download, Downloads } from './downloads.js';

export interface ImporterOptions {
  /** Wait before trying again; doubles up to 10 minutes for errors. */
  retryMs?: number;
  /** How long finished files may take to show up where Offbeat looks. */
  appearMs?: number;
  /** How long to keep trying while MusicBrainz cannot be reached. */
  giveUpMs?: number;
}

const MAX_WAIT_MS = 10 * 60_000;
const MAX_ERRORS = 5;

/**
 * Brings finished downloads into the library, one at a time. What is left to do is read from
 * the database, so a restart picks up where it stopped. Runs whenever Activity polls.
 */
export class Importer {
  private readonly forced = new Set<number>();
  private readonly tries = new Map<number, { since: number; errors: number; next: number }>();
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly downloads: Downloads,
    private readonly files: Pick<MusicFileStore, 'importDownload'>,
    private readonly metadata: Pick<Metadata, 'ensureAlbum'>,
    /** Where SABnzbd's folder is for Offbeat, when the two see it at different paths. */
    private readonly downloadPath: () => { remote: string; local: string } | null,
    private readonly log: FastifyBaseLogger,
    private readonly options: ImporterOptions = {},
  ) {}

  stop() {
    this.stopped = true;
  }

  /** Imports everything that is ready. Never throws, and never runs twice at once. */
  run(): Promise<void> {
    this.running ??= this.importAll()
      // During shutdown the database can close under it.
      .catch((error: unknown) => this.log.warn({ err: error }, 'Could not import downloads'))
      .finally(() => (this.running = null));
    return this.running;
  }

  /** Imports a blocked download although it does not match well. False when it is not blocked. */
  force(id: number): boolean {
    this.forced.add(id);
    this.tries.delete(id);
    if (!this.downloads.unblock(id)) {
      this.forced.delete(id);
      return false;
    }
    // A run already under way may be past this one.
    void this.run().then(() => this.run());
    return true;
  }

  private async importAll() {
    const seen = new Set<number>();
    while (!this.stopped) {
      const row = this.downloads.toImport().find((d) => !seen.has(d.id) && (this.tries.get(d.id)?.next ?? 0) <= Date.now());
      if (!row) return;
      seen.add(row.id);
      await this.importOne(row);
    }
  }

  private async importOne(row: Download) {
    const force = this.forced.delete(row.id);
    const tries = this.tries.get(row.id) ?? { since: Date.now(), errors: 0, next: 0 };
    this.tries.set(row.id, tries);
    const waited = Date.now() - tries.since;
    const block = (reasons: string[]) => {
      this.tries.delete(row.id);
      // Whoever forced it is watching, so that is not news.
      this.downloads.blocked(row, reasons, { quiet: force });
    };
    const wait = (why: string, ms = this.options.retryMs ?? 30_000) => {
      if (force) this.forced.add(row.id);
      tries.next = Date.now() + ms;
      this.downloads.waitingFor.set(row.id, why);
    };

    if (!row.path) return block(['SABnzbd did not say where it put the files']);
    if (!(await exists(localPath(row.path, this.downloadPath())))) {
      if (this.alreadyThere(row)) {
        this.tries.delete(row.id);
        this.downloads.imported(row, false);
        return;
      }
      // Past the wait, importing anyway gets the reason in the file store's own words.
      if (!force && waited < (this.options.appearMs ?? 15 * 60_000)) return wait('Waiting for the files to appear');
    }

    try {
      // Also for a release picked by hand for an album that is not in the library yet.
      await this.metadata.ensureAlbum(row.albumMbid);
    } catch (error) {
      if (error instanceof MusicBrainzNotFound || error instanceof HttpError) return block([error.message]);
      this.log.warn({ err: error, downloadId: row.id }, 'Could not look up the album of a download');
      if (waited < (this.options.giveUpMs ?? 24 * 3_600_000)) return wait('Waiting for MusicBrainz');
      return block(['The album could not be looked up on MusicBrainz']);
    }

    try {
      const result = await this.files.importDownload({
        path: row.path,
        albumMbid: row.albumMbid,
        quality: row.quality as ReleaseQuality,
        force,
      });
      if (result.status === 'blocked') return block(result.reasons);
      this.tries.delete(row.id);
      this.downloads.imported(row, result.upgraded);
    } catch (error) {
      this.log.warn({ err: error, downloadId: row.id }, 'An import went wrong');
      tries.errors++;
      if (tries.errors >= MAX_ERRORS) return block(["Something went wrong while importing. Offbeat's log says what"]);
      wait('Trying to import again soon', Math.min(MAX_WAIT_MS, (this.options.retryMs ?? 30_000) * 2 ** (tries.errors - 1)));
    }
  }

  /**
   * The folder is gone and the album got files since: Offbeat stopped after moving them in and
   * before writing that down.
   */
  private alreadyThere(row: Download): boolean {
    return !!this.db
      .select({ id: musicFiles.id })
      .from(musicFiles)
      .innerJoin(musicAlbums, eq(musicFiles.albumId, musicAlbums.id))
      .where(and(eq(musicAlbums.mbid, row.albumMbid), gte(musicFiles.addedAt, row.finishedAt ?? row.createdAt)))
      .get();
  }
}

/** SABnzbd's path as Offbeat sees it. */
export function localPath(path: string, map: { remote: string; local: string } | null): string {
  if (!map) return path;
  const plain = (text: string) => text.replace(/\\/g, '/').replace(/\/+$/, '');
  const remote = plain(map.remote);
  const given = plain(path);
  if (given !== remote && !given.startsWith(`${remote}/`)) return path;
  return `${map.local.replace(/[\\/]+$/, '')}${given.slice(remote.length)}`;
}

const exists = (path: string) => access(path).then(() => true, () => false);
