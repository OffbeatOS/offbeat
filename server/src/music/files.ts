import type { ScanStatus } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { SettingsStore } from '../settings/store.js';
import type { Editions } from './albums.js';
import { LibraryEditor } from './editing.js';
import { FileJobs } from './file-job.js';
import { Blocked, FileChanges } from './changes.js';
import type { ImportResult, Metadata, MusicFileStore } from './contracts.js';
import { type ImportInput, Importer } from './importer.js';
import { ArtistMover } from './moving.js';
import { RecycleFolder } from './recycle-folder.js';
import { Removed } from './removed.js';
import { Remover } from './removing.js';
import { Renamer } from './renaming.js';
import { type RootFolder, RootFolders } from './root-folders.js';
import { Scanner } from './scanner.js';
import type { FetchCover } from './tagging/cover.js';
import { ImportTags } from './tagging/on-import.js';
import { Tagger } from './tagging/tagger.js';

const KEY = 'library-scan';
const SCAN_EVERY_MS = 6 * 60 * 60_000;
/** Sooner after a scan that could not finish, for example while a disk is away. */
const RETRY_AFTER_MS = 60 * 60_000;
const CHECK_EVERY_MS = 10 * 60_000;

const savedSchema = z.object({
  state: z.enum(['running', 'done', 'failed']),
  scanned: z.number(),
  total: z.number().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});

export interface FileStoreOptions {
  /** How often to look for changes on disk; null never does by itself (tests). */
  scanEveryMs?: number | null;
  editions?: Editions;
  /** Where covers to put into files come from when there is none beside them. Without it, only those are used. */
  fetchCover?: FetchCover;
}

/** The files on disk: scanning root folders, importing downloads, and recycling what they replace. */
export class FileStore implements MusicFileStore {
  readonly folders: RootFolders;
  /** Every change to files goes through this, one at a time. */
  readonly changes: FileChanges;
  readonly recycleFolder: RecycleFolder;
  readonly remover: Remover;
  readonly renamer: Renamer;
  readonly editor: LibraryEditor;
  readonly mover: ArtistMover;
  readonly tagger: Tagger;
  /** Changes that take longer than a request. */
  readonly jobs: FileJobs;
  private readonly scanner: Scanner;
  readonly importer: Importer;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: { done: Promise<void>; folders: string } | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    readonly metadata: Metadata,
    private readonly log: FastifyBaseLogger,
    private readonly options: FileStoreOptions = {},
  ) {
    this.folders = new RootFolders(db, settings);
    this.changes = new FileChanges(db, settings, this.folders, log);
    this.recycleFolder = new RecycleFolder(settings, this.folders);
    const removed = new Removed(db, settings);
    this.remover = new Remover(db, this.folders, this.changes, this.recycleFolder, removed);
    this.renamer = new Renamer(db, settings, this.folders, this.changes);
    this.editor = new LibraryEditor(db, settings, metadata, this.folders, this.changes);
    this.mover = new ArtistMover(db, this.folders, this.changes);
    const fetchCover = options.fetchCover ?? (async () => null);
    this.tagger = new Tagger(db, this.folders, this.changes, this.recycleFolder, fetchCover);
    this.jobs = new FileJobs(log);
    this.scanner = new Scanner(db, settings, metadata, this.folders, this.changes, removed, log, options.editions);
    this.importer = new Importer(db, settings, metadata, this.folders, this.changes, this.recycleFolder, log, new ImportTags(settings, fetchCover, log), options.editions);
  }

  /** Scans on a schedule, and at once when a restart cut a scan short. */
  start(): void {
    this.stopped = false;
    // Puts back what was cut short when Offbeat last stopped. It tries again before the next change if it cannot now.
    void this.changes.exclusive(async () => undefined).catch((error: unknown) => this.log.warn({ err: error }, 'Could not put files back yet'));
    if (this.options.scanEveryMs === null) return;
    const check = () => {
      try {
        if (this.isDue()) void this.begin({ tryAll: false });
      } catch (error) {
        // Trouble with the database shows in the health check; it must not keep the app from starting.
        this.log.error({ err: error }, 'Could not start the library scan');
      }
    };
    check();
    this.timer = setInterval(check, CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.scanner.stop();
    this.jobs.stop();
  }

  /**
   * Scans every root folder; `scanStatus` says so before this returns. One scan
   * runs at a time: asking during one waits for it, and scans again only when
   * folders were added or removed since it began.
   */
  scan(): Promise<void> {
    return this.begin({ tryAll: true });
  }

  scanStatus(): ScanStatus {
    const counts = this.scanner.counts();
    const saved = this.saved();
    if (this.running) return { state: 'running', ...this.scanner.progress, ...counts, finishedAt: saved?.finishedAt ?? null, error: null };
    if (!saved) return { state: 'never', scanned: 0, total: null, ...counts, finishedAt: null, error: null };
    if (saved.state === 'running') return { ...saved, state: 'failed', ...counts, error: 'The last scan was interrupted. The next one carries on from there.' };
    return { ...saved, state: saved.state, ...counts };
  }

  importDownload(input: ImportInput): Promise<ImportResult> {
    return this.importer.import(input);
  }

  /** Moves files out of the library into the recycle folder. */
  recycle(fileIds: number[]): Promise<void> {
    return this.remover.recycle(fileIds);
  }

  private begin({ tryAll }: { tryAll: boolean }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const folders = signature(this.folders.list());
    if (this.running) {
      if (this.running.folders === folders) return this.running.done;
      return this.running.done.then(() => this.begin({ tryAll }));
    }
    const finishedAt = this.saved()?.finishedAt ?? null;
    this.save({ state: 'running', scanned: 0, total: null, finishedAt, error: null });
    const done = this.scanner
      .run({ tryAll })
      .catch((error: unknown) => {
        if (error instanceof Blocked) return error.message;
        if (!this.stopped) this.log.error({ err: error }, 'The library scan failed');
        return 'The scan stopped because something went wrong. Check the server logs.';
      })
      .then((error) => {
        this.running = null;
        // Left as running, so the next start carries on.
        if (this.stopped) return;
        this.save({ state: error ? 'failed' : 'done', ...this.scanner.progress, finishedAt: new Date().toISOString(), error });
      });
    this.running = { done, folders };
    return done;
  }

  private isDue(): boolean {
    if (this.running || !this.folders.list().length) return false;
    const saved = this.saved();
    if (!saved || saved.state === 'running' || !saved.finishedAt) return true;
    const wait = this.options.scanEveryMs ?? SCAN_EVERY_MS;
    return Date.now() - Date.parse(saved.finishedAt) >= (saved.state === 'failed' ? Math.min(wait, RETRY_AFTER_MS) : wait);
  }

  private saved() {
    return this.settings.get(KEY, savedSchema);
  }

  private save(value: z.infer<typeof savedSchema>) {
    this.settings.set(KEY, value, { encrypted: false });
  }
}

const signature = (folders: RootFolder[]) => folders.map((folder) => folder.id).join();
