import type { PathMap, ReleaseQuality } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { access } from 'node:fs/promises';
import { HttpError } from '../api/errors.js';
import { MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import type { Metadata, MusicFileStore } from '../music/contracts.js';
import { mapPath } from '../music/paths.js';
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
    private readonly downloads: Downloads,
    private readonly files: Pick<MusicFileStore, 'importDownload'>,
    private readonly metadata: Pick<Metadata, 'ensureAlbum'>,
    /** Where a client's downloads are for Offbeat, when the two see them at different paths. */
    private readonly pathMap: (clientId: string) => PathMap | null,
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

    if (!row.path) return block(['The download client did not say where it put the files']);
    const pathMap = this.pathMap(row.clientId);
    const local = pathMap ? mapPath(row.path, pathMap) : row.path;
    // Outside the mapped folder there is nothing to wait for; the file store says so.
    if (local !== null && !(await exists(local))) {
      // Past the wait, importing anyway gets the file store's own answer: it remembers imports it
      // finished just before a restart, and otherwise says what is wrong.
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
        // The client's own path, the same in every attempt: the file store remembers imports by it.
        path: row.path,
        title: row.releaseTitle,
        pathMap,
        albumMbid: row.albumMbid,
        quality: row.quality as ReleaseQuality,
        force,
        ...(row.protocol === 'torrent' ? { shared: true } : {}),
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
}

const exists = (path: string) => access(path).then(() => true, () => false);
