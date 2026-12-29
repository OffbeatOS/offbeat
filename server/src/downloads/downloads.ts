import type { ActivityItem } from '@offbeat/shared';
import { type SQL, and, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { formatTimeLeft } from '../activity/mapping.js';
import { HttpError } from '../api/errors.js';
import type { Db } from '../db/index.js';
import { downloads, musicAlbums, musicHistory, releaseBlocklist, requests, users } from '../db/schema.js';
import type { Finder } from '../finder/finder.js';
import type { ImageUrls } from '../library/image-urls.js';
import type { SettingsStore } from '../settings/store.js';
import { type DownloadClient, DownloadClientError, type DownloadJob, DownloadRefused } from './client.js';
import type { ConnectedClient, DownloadClients } from './clients.js';
import type { Discard } from './discard.js';
import type { ReleaseFile } from './release-file.js';
import { type Grab, type SentNote, SentNotes } from './sent-notes.js';
import { Stalled } from './stalled.js';

export type Download = typeof downloads.$inferSelect;
type Status = Download['status'];

/** What happened to a download. Each is sent once, right after it is recorded. */
export type DownloadEvent =
  | { type: 'changed' }
  | { type: 'imported'; download: Download; upgraded: boolean }
  | { type: 'failed'; download: Download; reason: string | null }
  | { type: 'blocked'; download: Download; reasons: string[] };

/** A client can lose sight of a job for a moment as it moves to the history; only believe it after this many polls. */
const MISSES_UNTIL_GONE = 3;
/** Torrent clients take one in after they have answered, so it may not be listed right away. */
const SHOWS_UP_MS = 60_000;
/** A torrent that gets nothing for this long is shown as stalled. Before that it is only looking for others. */
const STALLED_AFTER_MS = 5 * 60_000;
/** After this long without a sign of a release that may have been taken, it was not. */
const SETTLES_MS = 2 * 60_000;
/** How long a stalled torrent must be seen that way in one go before Offbeat gives up on it. */
const WATCH_MS = 10 * 60_000;
/** How far the clocks of Offbeat and a client may be apart. */
const CLOCK_SKEW_MS = 10 * 60_000;

/** Whether a torrent is the one Offbeat added for this download, and not one a person added again later. */
export const isOurs = (row: Pick<Download, 'createdAt'>, job: DownloadJob): boolean =>
  !job.sharing?.addedAt || job.sharing.addedAt <= row.createdAt.getTime() + CLOCK_SKEW_MS;

export interface DownloadsOptions {
  /** How long to watch a stalled torrent before giving up on it, whatever was seen before a restart. */
  watchMs?: number;
  /** When to believe that a client which stopped answering did not take a release. */
  settlesMs?: number;
}

/**
 * The downloads Offbeat started: sends a release to a download client, follows it, and records
 * what became of it. Every step is a row, so all of it survives a restart. Files are
 * brought into the library by the Importer.
 */
export class Downloads {
  /** What its client last said about each download. */
  private readonly live = new Map<number, DownloadJob>();
  private readonly misses = new Map<number, number>();
  /** Albums being sent right now, so a double click cannot download twice. */
  private readonly sending = new Set<string>();
  /** Downloads whose files are being taken away right now, so nothing imports them meanwhile. */
  private readonly discarding = new Set<number>();
  /** Torrents being taken out of their client right now, so none is taken up again meanwhile. */
  private readonly leaving = new Set<string>();
  private readonly notes: SentNotes;
  private readonly stalled: Stalled;
  private readonly listeners = new Set<(event: DownloadEvent) => void>();
  /** What a finished download is waiting for, when it cannot be imported yet. */
  readonly waitingFor = new Map<number, string>();
  /** Set when a client could not be asked on the last refresh. */
  error: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly clients: DownloadClients,
    private readonly finder: Finder,
    private readonly images: ImageUrls,
    private readonly discard: (what: Discard) => Promise<void>,
    settings: SettingsStore,
    private readonly log: FastifyBaseLogger,
    private readonly options: DownloadsOptions = {},
  ) {
    this.notes = new SentNotes(settings);
    this.stalled = new Stalled(settings);
  }

  subscribe(listener: (event: DownloadEvent) => void) {
    this.listeners.add(listener);
  }

  /** Sends one of the releases a recent search found for this album to the first client that takes it. */
  async start(
    albumMbid: string,
    releaseId: string,
    user: { id: number; username: string } | null,
    { automatic = false } = {},
  ): Promise<void> {
    if (!this.clients.ready('usenet').length && !this.clients.ready('torrent').length) throw new HttpError(409, 'Connect a download client in Settings, Integrations first');
    if (this.has(albumMbid, ['active', 'completed']) || this.sending.has(albumMbid)) {
      throw new HttpError(409, 'This album is already downloading. Cancel that in Activity first to choose another release.');
    }
    this.sending.add(albumMbid);
    try {
      await this.checkEarlier(albumMbid);
      const { album, release, file } = await this.finder.file(albumMbid, releaseId);
      const grab: Grab = {
        protocol: file.kind === 'nzb' ? 'usenet' : 'torrent',
        albumMbid,
        albumTitle: album.title,
        artistMbid: album.artistMbid,
        artistName: album.artistName,
        releaseTitle: release.title,
        releaseId: release.id,
        indexer: release.indexer,
        quality: release.quality,
        automatic,
        userId: user?.id ?? null,
        requestedBy: user?.username ?? null,
      };
      const { jobId, client } = await this.send(file, grab);
      this.taken(grab, jobId, client);
    } finally {
      this.sending.delete(albumMbid);
    }
    this.emit({ type: 'changed' });
  }

  /** Records a release that a client has now. */
  private taken(grab: Grab, jobId: string, client: ConnectedClient) {
    const { albumMbid, albumTitle, artistMbid, artistName, releaseTitle } = grab;
    this.db.transaction((tx) => {
      // A new try replaces the ones it answers.
      for (const old of this.ofAlbum(albumMbid, ['failed', 'blocked'])) {
        if (old.status === 'blocked') this.blocklist(old, 'It could not be imported');
        tx.update(downloads).set({ status: 'dismissed' }).where(eq(downloads.id, old.id)).run();
      }
      const { id } = tx.insert(downloads).values({ ...grab, jobId, clientId: client.id }).returning({ id: downloads.id }).get();
      tx.insert(musicHistory).values({ event: 'grabbed', albumMbid, albumTitle, artistMbid, artistName, downloadId: id, detail: releaseTitle }).run();
      // The same connection, so it goes together with the row that replaces it.
      this.notes.drop(albumMbid);
    });
    this.log.info({ albumMbid, jobId, client: client.name, indexer: grab.indexer, automatic: grab.automatic }, 'Sent a release to a download client');
  }

  /** Hands a release to the first client that takes it. */
  private async send(file: ReleaseFile, grab: Grab): Promise<{ jobId: string; client: ConnectedClient }> {
    const clients = this.clients.ready(grab.protocol);
    let failure: DownloadClientError | null = null;
    for (const [i, client] of clients.entries()) {
      try {
        // A client that is down shows here, before it could have taken anything.
        if (i < clients.length - 1) await client.client.categories();
        return { jobId: await this.hand(client, file, grab), client };
      } catch (error) {
        // It may be downloading it after all, and two clients should not both do so.
        if (!(error instanceof DownloadClientError) || error.maybeTaken) throw error;
        this.log.warn({ client: client.name, reason: error.message }, 'A download client did not take a release');
        // A client that looked at the release and refused it says more about it than one that is down.
        if (!failure || (error instanceof DownloadRefused && !(failure instanceof DownloadRefused))) failure = error;
      }
    }
    throw failure ?? new HttpError(409, `Connect a ${grab.protocol === 'torrent' ? 'torrent' : 'Usenet'} client in Settings, Integrations first`);
  }

  private async hand({ id, name, category, client }: ConnectedClient, file: ReleaseFile, grab: Grab): Promise<string> {
    const ticket = client.ticket(file, grab.releaseTitle);
    if (grab.protocol === 'torrent') {
      const [there] = await client.sent(ticket, category);
      if (there) {
        if (this.leaving.has(`${id} ${there}`)) throw new DownloadClientError(`${name} is just removing this torrent. Try again in a minute.`);
        const [job] = await client.jobs([there]);
        if (job && this.addedHere(id, job)) return there;
        // Someone's own. Taking it up would have Offbeat remove it one day.
        throw new DownloadRefused(`${name} has this torrent already, and Offbeat did not add it. Import its files in Manage, or remove it there first.`);
      }
    }
    const note: SentNote = { clientId: id, ticket, category, at: Date.now(), grab };
    this.notes.write(note);
    try {
      return await client.add(file, grab.releaseTitle, category, ticket);
    } catch (error) {
      if (!(error instanceof DownloadClientError) || !error.maybeTaken) {
        this.notes.drop(grab.albumMbid);
        throw error;
      }
      const found = await this.find(client, note).catch(() => null);
      if (found) return found;
      throw error;
    }
  }

  /** Whether a torrent in a client came from Offbeat, and was not taken out since. */
  private addedHere(clientId: string, job: DownloadJob): boolean {
    return this.db
      .select()
      .from(downloads)
      .where(and(eq(downloads.clientId, clientId), eq(downloads.jobId, job.id), isNull(downloads.clearedAt), ne(downloads.status, 'removed')))
      .all()
      .some((row) => isOurs(row, job));
  }

  /** The job that came from a note, when its client has it. */
  private async find(client: DownloadClient, { clientId, ticket, category, grab }: SentNote): Promise<string | null> {
    const found = await client.sent(ticket, category);
    if (!found.length || grab.protocol === 'torrent') return found[0] ?? null;
    // One of the same name from before is another job.
    const known = this.db.select({ jobId: downloads.jobId }).from(downloads).where(and(eq(downloads.clientId, clientId), inArray(downloads.jobId, found))).all();
    return found.find((jobId) => !known.some((row) => row.jobId === jobId)) ?? null;
  }

  /** Finds out what became of a release whose client stopped answering. The note stays while that is not sure. */
  private async settle(note: SentNote) {
    const client = this.clients.all().get(note.clientId);
    const found = client ? await this.find(client.client, note) : null;
    // Another look at the same note may have been quicker.
    if (this.notes.of(note.grab.albumMbid)?.at !== note.at) return;
    if (client && found) {
      this.taken(note.grab, found, client);
      this.emit({ type: 'changed' });
    } else if (!client || Date.now() - note.at >= (this.options.settlesMs ?? SETTLES_MS)) this.notes.drop(note.grab.albumMbid);
  }

  /** Before a release is sent for an album: whether an earlier one arrived after all. */
  private async checkEarlier(albumMbid: string) {
    const note = this.notes.of(albumMbid);
    if (!note) return;
    await this.settle(note);
    if (this.has(albumMbid, ['active'])) throw new HttpError(409, 'The release that was sent before did arrive, and is downloading now.');
    if (this.notes.of(albumMbid)) {
      const { name } = this.clients.all().get(note.clientId)!;
      throw new DownloadClientError(`${name} stopped answering while it was taking a release for this album. Offbeat is checking whether it has it. Try again in a few minutes.`);
    }
  }

  /** Asks the clients about everything still going. Never throws: trouble ends up in `error`. */
  async refresh(): Promise<void> {
    try {
      for (const note of this.notes.all()) {
        // One that is being sent right now is not in doubt yet.
        if (this.sending.has(note.grab.albumMbid)) continue;
        await this.settle(note).catch((error: unknown) => this.log.warn({ err: error }, 'Could not check whether a download client took a release'));
      }
      const active = this.db.select().from(downloads).where(eq(downloads.status, 'active')).all();
      if (!active.length) {
        this.error = null;
        return;
      }
      const clients = [...this.clients.all().values()];
      const trouble = await Promise.all(
        clients.map(async (client) => {
          const rows = active.filter((row) => row.clientId === client.id);
          try {
            if (rows.length) await this.follow(client, rows);
            return null;
          } catch (error) {
            for (const row of rows) this.stalled.lostSight(row.id);
            // One client being down says nothing about the others.
            this.log.warn({ err: error, client: client.name }, 'Could not refresh downloads');
            const message = error instanceof DownloadClientError ? error.message : `Could not load downloads from ${client.name}.`;
            return clients.length > 1 ? `${client.name}: ${message}` : message;
          }
        }),
      );
      this.error = trouble.filter((message) => message !== null).join(' ') || null;
    } catch (error) {
      this.error = 'Could not load downloads';
      this.log.warn({ err: error }, 'Could not refresh downloads');
    }
  }

  private async follow({ client, torrents }: ConnectedClient, rows: Download[]) {
    const jobs = new Map((await client.jobs(rows.map((row) => row.jobId))).map((job) => [job.id, job]));
    for (const row of rows) {
      const job = jobs.get(row.jobId);
      if (!job) {
        if (row.protocol === 'torrent' && Date.now() - row.createdAt.getTime() < SHOWS_UP_MS) continue;
        const misses = (this.misses.get(row.id) ?? 0) + 1;
        this.misses.set(row.id, misses);
        if (misses >= MISSES_UNTIL_GONE) this.finish(row, { status: 'removed' });
        continue;
      }
      this.misses.delete(row.id);
      this.live.set(row.id, job);
      if (row.protocol === 'torrent') {
        this.stalled.note(row.id, job);
        if (job.state === 'stalled' && row.automatic && torrents?.stalledHours && (await this.giveUp(client, row, job, torrents.stalledHours))) continue;
      }
      if (job.state === 'completed') this.finish(row, { status: 'completed', path: job.path });
      else if (job.state === 'failed') this.failed(row, job.error);
    }
  }

  /** Gives up on a torrent Offbeat picked itself, once it was stalled too long. The next search picks another release. */
  private async giveUp(client: DownloadClient, row: Download, job: DownloadJob, hours: number): Promise<boolean> {
    if (!this.stalled.isOver(row.id, hours * 3_600_000, this.options.watchMs ?? WATCH_MS)) return false;
    // Before it is recorded: when this fails, the next poll tries again.
    if (isOurs(row, job)) await client.cancel(row.jobId);
    this.failed(row, job.error ?? `Nobody shared the rest of it for ${hours} ${hours === 1 ? 'hour' : 'hours'}`, { clearedAt: new Date() });
    return true;
  }

  /**
   * Takes a shared torrent out of its client, with the files it downloaded. False, doing nothing,
   * while any other download still needs it.
   */
  async takeOut(row: Download): Promise<boolean> {
    const key = `${row.clientId} ${row.jobId}`;
    const client = this.clients.all().get(row.clientId);
    // A release being sent may turn out to be this very torrent.
    if (!client || this.sending.size || this.leaving.has(key)) return false;
    const busy = this.db
      .select({ id: downloads.id })
      .from(downloads)
      .where(and(eq(downloads.clientId, row.clientId), eq(downloads.jobId, row.jobId), inArray(downloads.status, ['active', 'completed', 'blocked'])))
      .get();
    if (busy) return false;
    this.leaving.add(key);
    try {
      await client.client.cancel(row.jobId);
      this.markCleared(row);
      return true;
    } finally {
      this.leaving.delete(key);
    }
  }

  /** Notes that a torrent is not in its client any more, for every download it was used for. */
  markCleared(row: Pick<Download, 'clientId' | 'jobId'>) {
    this.db
      .update(downloads)
      .set({ clearedAt: new Date() })
      .where(and(eq(downloads.clientId, row.clientId), eq(downloads.jobId, row.jobId), isNull(downloads.clearedAt)))
      .run();
  }

  get(id: number): Download | undefined {
    return this.db.select().from(downloads).where(eq(downloads.id, id)).get();
  }

  /** Whether this album has a download in one of these states. */
  has(albumMbid: string, statuses: Status[]): boolean {
    return this.ofAlbum(albumMbid, statuses).length > 0;
  }

  ofAlbum(albumMbid: string, statuses: Status[]): Download[] {
    return this.db
      .select()
      .from(downloads)
      .where(and(eq(downloads.albumMbid, albumMbid), inArray(downloads.status, statuses)))
      .all();
  }

  /** Finished downloads that are not in the library yet, oldest first. */
  toImport(): Download[] {
    return this.db.select().from(downloads).where(eq(downloads.status, 'completed')).orderBy(downloads.finishedAt, downloads.id).all();
  }

  /**
   * Stops a download that is still going, or clears one that needed attention. With `deleteFiles`,
   * what that one downloaded goes too: its files, and its place in the client's history.
   */
  async remove(id: number, { deleteFiles = false } = {}): Promise<boolean> {
    const row = this.get(id);
    if (row?.status === 'failed' || row?.status === 'blocked') {
      if (deleteFiles) await this.clearOut(row);
      if (row.status === 'blocked') this.blocklist(row, 'It could not be imported');
      // A failure is in the history already.
      return this.move(row, row.status, { status: 'dismissed' }, () => {
        if (row.status === 'blocked') this.record(row, 'cancelled', 'It was downloaded, but not imported.');
      });
    }
    if (row?.status !== 'active') return false;
    await this.clientOf(row).client.cancel(row.jobId);
    this.finish(row, { status: 'removed' }, () => this.record(row, 'cancelled', null));
    if (row.protocol === 'torrent') this.markCleared(row);
    return true;
  }

  private async clearOut(row: Download) {
    if (!row.path) return;
    if (this.discarding.has(row.id)) throw new HttpError(409, 'These files are being deleted already');
    this.discarding.add(row.id);
    try {
      const client = this.clientOf(row);
      // A torrent's folder has the torrent's own name, and is recorded only when it is surely its own.
      const title = row.protocol === 'torrent' ? row.path.split(/[\\/]/).at(-1)! : row.releaseTitle;
      await this.discard({ path: row.path, title, client });
      await client.client.forget(row.jobId);
      if (row.protocol === 'torrent') this.markCleared(row);
      this.log.info({ downloadId: row.id, client: client.name }, 'Moved the files of a dismissed download to the recycle folder');
    } finally {
      this.discarding.delete(row.id);
    }
  }

  private clientOf(row: Download): ConnectedClient {
    const client = this.clients.all().get(row.clientId);
    if (!client) throw new HttpError(409, 'The download client that had this is no longer connected');
    return client;
  }

  /** Stops following what a client had, because Offbeat is about to forget the client. */
  clientForgotten(clientId: string) {
    const rows = this.db.select().from(downloads).where(and(eq(downloads.clientId, clientId), eq(downloads.status, 'active'))).all();
    for (const row of rows) this.finish(row, { status: 'removed' }, () => this.record(row, 'cancelled', 'Its download client was removed from Offbeat.'));
    this.notes.dropClient(clientId);
  }

  /**
   * Gives up on a blocked download, so another release can be tried. It stays listed as failed
   * until one is found.
   */
  reject(row: Download) {
    if (row.status !== 'blocked') return;
    this.blocklist(row, 'It could not be imported');
    this.move(row, 'blocked', { status: 'failed', finishedAt: new Date() });
  }

  /** Puts a blocked download back in line to be imported. */
  unblock(id: number): boolean {
    if (this.discarding.has(id)) return false;
    const row = this.get(id);
    return row?.status === 'blocked' && this.move(row, 'blocked', { status: 'completed', error: null });
  }

  // Told by the Importer ---------------------------------------------------------

  imported(row: Download, upgraded: boolean) {
    if (!this.move(row, 'completed', { status: 'imported', error: null }, () => this.record(row, upgraded ? 'upgraded' : 'imported', row.releaseTitle))) return;
    this.waitingFor.delete(row.id);
    this.log.info({ downloadId: row.id, albumMbid: row.albumMbid, upgraded }, 'Imported a download');
    this.emit({ type: 'imported', download: row, upgraded });
    this.tidy(row);
  }

  blocked(row: Download, reasons: string[], { quiet = false } = {}) {
    if (!this.move(row, 'completed', { status: 'blocked', error: reasons.join('\n') })) return;
    this.waitingFor.delete(row.id);
    this.log.info({ downloadId: row.id, albumMbid: row.albumMbid, reasons }, 'A download could not be imported');
    if (!quiet) this.emit({ type: 'blocked', download: row, reasons });
  }

  // Releases not to take again -----------------------------------------------------

  blocklist(row: Pick<Download, 'albumMbid' | 'releaseId' | 'releaseTitle'>, reason: string) {
    if (!row.releaseId) return;
    this.db
      .insert(releaseBlocklist)
      .values({ albumMbid: row.albumMbid, releaseId: row.releaseId, releaseTitle: row.releaseTitle, reason })
      .onConflictDoNothing()
      .run();
  }

  /** How many downloads of an album failed since then. */
  failuresSince(albumMbid: string, since: Date): number {
    return this.db
      .select({ id: musicHistory.id })
      .from(musicHistory)
      .where(and(eq(musicHistory.albumMbid, albumMbid), eq(musicHistory.event, 'failed'), gt(musicHistory.at, since)))
      .all().length;
  }

  // Activity -----------------------------------------------------------------------

  /** What Activity shows. A failure is left out while its album is being searched for again. */
  activity(searching: ReadonlySet<string>): { attention: ActivityItem[]; inProgress: ActivityItem[] } {
    const clients = this.clients.all();
    const rows = this.db
      .select()
      .from(downloads)
      .where(inArray(downloads.status, ['active', 'completed', 'blocked', 'failed']))
      .orderBy(desc(downloads.finishedAt), desc(downloads.id))
      .all();
    const sources = this.sources(rows);
    const items = (statuses: Status[]) =>
      rows
        .filter((row) => statuses.includes(row.status) && !(row.status === 'failed' && searching.has(row.albumMbid)))
        // With its client forgotten there is nobody to ask, so nothing to say about an active one.
        .filter((row) => row.status !== 'active' || clients.has(row.clientId))
        .map((row) => this.item(row, sources.get(row.id)!, clients.get(row.clientId)?.name));
    return {
      attention: items(['blocked', 'failed']),
      inProgress: items(['active', 'completed']),
    };
  }

  /** Who asked for each download: whoever picked the release, or added the album. */
  sources(rows: Download[]): Map<number, string> {
    const names = new Map(this.db.select({ id: users.id, username: users.username }).from(users).all().map((u) => [u.id, u.username]));
    const added = this.requested(rows.map((r) => r.albumMbid));
    return new Map(
      rows.map((row) => {
        const name = row.userId === null ? undefined : names.get(row.userId);
        const own = name ? `requested by ${name}` : row.requestedBy ? `requested by ${row.requestedBy} (removed)` : null;
        return [row.id, own ?? added.get(row.albumMbid) ?? (row.automatic ? 'Found by Offbeat' : 'Requested in Offbeat')];
      }),
    );
  }

  /** "requested by <user>" per album somebody added by itself. The latest request counts. */
  requested(albumMbids: string[]): Map<string, string> {
    if (!albumMbids.length) return new Map();
    const rows = this.db
      .select({ albumMbid: requests.albumMbid, username: users.username, requestedBy: requests.requestedBy })
      .from(requests)
      .leftJoin(users, eq(requests.userId, users.id))
      .where(inArray(requests.albumMbid, [...new Set(albumMbids)]))
      .orderBy(requests.id)
      .all();
    // A removed user keeps their name on what they asked for, marked as removed so a
    // new account with the same name is never credited with it (user ids are not reused).
    return new Map(
      rows.map((r) => [
        r.albumMbid!,
        r.username ? `requested by ${r.username}` : r.requestedBy ? `requested by ${r.requestedBy} (removed)` : 'Requested in Offbeat',
      ]),
    );
  }

  private item(row: Download, source: string, client?: string): ActivityItem {
    const base = {
      id: `download:${row.id}`,
      albumMbid: row.albumMbid,
      albumTitle: row.albumTitle,
      artistMbid: row.artistMbid,
      artistName: row.artistName,
      coverUrl: this.images.releaseGroupCover(row.albumMbid),
      source,
      reason: null,
      messages: [],
      progress: null,
      canRetry: false,
      canCancel: true,
      canImport: false,
      canDeleteFiles: client !== undefined && !!row.path && (row.status === 'blocked' || row.status === 'failed'),
    };
    const reasons = (row.error ?? '').split('\n').filter(Boolean);
    if (row.status === 'blocked') {
      return {
        ...base,
        state: 'import-blocked',
        detail: 'Downloaded, not imported',
        reason: reasons.length === 1 ? sentences(reasons) : 'Downloaded, but Offbeat would not import it by itself. See the details.',
        messages: reasons,
        canRetry: true,
        canImport: true,
      };
    }
    if (row.status === 'failed') {
      // Only a finished download has a path: that one failed at the import.
      const what = row.path ? 'This download could not be imported' : `${client ?? 'The download client'} could not finish this download`;
      const why = reasons.length ? `${what}: ${sentences(reasons)}` : `${what}.`;
      const next = this.searchedSince(row)
        ? 'Offbeat looked for another release and found none that is good enough.'
        : "Retry to look for another release, or choose one on the album's page.";
      return { ...base, state: 'failed', detail: 'Download failed', reason: `${why} ${next}`, messages: row.path ? reasons : [], canRetry: true };
    }
    if (row.status === 'completed') {
      return { ...base, state: 'importing', detail: this.waitingFor.get(row.id) ?? 'Importing into your library', canCancel: false };
    }
    const job = this.live.get(row.id);
    switch (job?.state) {
      case 'downloading': {
        const left = formatTimeLeft(job.timeLeft);
        const pct = `${Math.round((job.progress ?? 0) * 100)}%`;
        return { ...base, state: 'downloading', progress: job.progress, detail: [pct, left].filter(Boolean).join(', ') };
      }
      case 'stalled': {
        const since = this.stalled.since(row.id);
        const pct = job.progress ? `${Math.round(job.progress * 100)}%` : '';
        if (job.error) return { ...base, state: 'stalled', progress: job.progress, detail: job.error };
        if (since !== null && Date.now() - since >= STALLED_AFTER_MS) {
          return { ...base, state: 'stalled', progress: job.progress, detail: [pct, pct ? 'nobody is sharing the rest right now' : 'Nobody is sharing it right now'].filter(Boolean).join(', ') };
        }
        return pct
          ? { ...base, state: 'downloading', progress: job.progress, detail: pct }
          : { ...base, state: 'queued', detail: 'Looking for others who share it' };
      }
      case 'paused':
        return { ...base, state: 'paused', progress: job.progress, detail: `Paused in ${client}` };
      case 'processing':
        if (row.protocol === 'torrent') return { ...base, state: 'downloading', progress: job.progress, detail: `Checking or moving the files in ${client}`, canCancel: false };
        return { ...base, state: 'processing', detail: `Checking and unpacking in ${client}`, canCancel: false };
      default:
        return { ...base, state: 'queued', detail: `Waiting in ${client}` };
    }
  }

  // Internals ------------------------------------------------------------------------

  private searchedSince(row: Download): boolean {
    const album = this.db.select({ at: musicAlbums.searchedAt }).from(musicAlbums).where(eq(musicAlbums.mbid, row.albumMbid)).get();
    return !!album?.at && !!row.finishedAt && album.at > row.finishedAt;
  }

  private failed(row: Download, reason: string | null, more: Partial<Download> = {}) {
    if (!this.finish(row, { status: 'failed', error: reason, ...more }, () => {
      this.blocklist(row, reason ?? 'The download failed');
      this.record(row, 'failed', reason);
    })) return;
    this.emit({ type: 'failed', download: row, reason });
    this.tidy(row);
  }

  /** Clears a download that is over from its client's history. What Offbeat recorded stands either way. */
  private tidy(row: Download) {
    // A torrent goes on being shared; `Seeding` sees to it.
    if (row.protocol === 'torrent') return;
    void this.clients
      .all()
      .get(row.clientId)
      ?.client.forget(row.jobId)
      .catch((error: unknown) => this.log.warn({ err: error, downloadId: row.id }, "Could not clear a download from its client's history"));
  }

  private finish(row: Download, change: Partial<Download>, also?: () => void): boolean {
    const moved = this.move(row, 'active', { ...change, finishedAt: new Date() }, also);
    this.live.delete(row.id);
    this.misses.delete(row.id);
    if (row.protocol === 'torrent') this.stalled.forget(row.id);
    return moved;
  }

  /**
   * Changes a download that is still in the state it was read in. False when something else got
   * there first, so nothing is ever recorded or told twice.
   */
  private move(row: Download, from: Status, change: Partial<Download>, also?: () => void): boolean {
    const moved = this.db.transaction((tx) => {
      const { changes } = tx
        .update(downloads)
        .set(change)
        .where(and(eq(downloads.id, row.id), eq(downloads.status, from)) as SQL)
        .run();
      if (changes) also?.();
      return changes > 0;
    });
    if (moved) this.emit({ type: 'changed' });
    return moved;
  }

  private record(row: Download, event: 'imported' | 'upgraded' | 'failed' | 'cancelled', detail: string | null) {
    this.db
      .insert(musicHistory)
      .values({ event, albumMbid: row.albumMbid, albumTitle: row.albumTitle, artistMbid: row.artistMbid, artistName: row.artistName, downloadId: row.id, detail })
      .run();
  }

  private emit(event: DownloadEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.warn({ err: error }, 'Download listener failed');
      }
    }
  }
}

/** Reasons as running text, whether or not they end in a period themselves. */
export const sentences = (reasons: string[]) => reasons.map((text) => `${text.replace(/\.$/, '')}.`).join(' ');
