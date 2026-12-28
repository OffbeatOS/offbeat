import type {
  ChannelKind,
  Delivery,
  DeliveryResult,
  NotificationEvent,
  WebhookPayload,
} from '@offbeat/shared';
import { NOTIFICATION_EVENTS } from '@offbeat/shared';
import { and, desc, eq, gte, lt, lte } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { deliveries, musicAlbums, musicArtists } from '../db/schema.js';
import { recordJob } from '../library/jobs.js';
import { type DownloadEvent, sentences } from '../downloads/downloads.js';
import { releaseTime } from '../music/pick.js';
import type { SettingsStore } from '../settings/store.js';
import { type Message, PermanentError, RetryableError, sendDiscord, sendWebhook } from './channels.js';

const SETTINGS = 'notifications';
const STATE = 'notifications-state';

const event = z.enum(NOTIFICATION_EVENTS as [NotificationEvent, ...NotificationEvent[]]);
const result = z.object({ ok: z.boolean(), at: z.string(), error: z.string().nullable() });
export const notificationSettingsSchema = z.object({
  publicUrl: z.string().nullable().default(null),
  discord: z
    .object({ enabled: z.boolean(), url: z.string(), events: z.array(event), lastTest: result.nullable().default(null) })
    .nullable()
    .default(null),
  webhook: z
    .object({
      enabled: z.boolean(),
      url: z.string(),
      secret: z.string().nullable(),
      events: z.array(event),
      lastTest: result.nullable().default(null),
    })
    .nullable()
    .default(null),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

const stateSchema = z.object({
  /** Release groups that are recent or due and were already seen; null until the first check (which only records them). */
  knownAlbums: z.array(z.string()).nullable().default(null),
});

export interface NotifierOptions {
  /** Waits before each retry of a failed send. */
  retryDelaysMs?: number[];
  /** How often to look for new releases; null turns it off (tests). */
  releaseCheckMs?: number | null;
}

const DEFAULT_RETRIES_MS = [30_000, 120_000, 600_000];
const RELEASE_CHECK_MS = 15 * 60_000;
const DAY_MS = 24 * 3600_000;
/** Albums that came out this recently, or are due this soon, can be news. */
const RECENT_MS = 7 * DAY_MS;
const AHEAD_MS = 90 * DAY_MS;
/** An artist's albums only count as new releases after its first day in the library. */
const NEW_ARTIST_GRACE_MS = DAY_MS;
const KEEP_DELIVERIES = 200;

const TITLES: Record<NotificationEvent | 'test', string> = {
  'album-imported': 'Album imported',
  'download-failed': 'Download failed',
  'import-blocked': 'Import blocked',
  'new-release': 'New release',
  test: 'Test from Offbeat',
};

interface Subject {
  artist: { mbid: string | null; name: string } | null;
  album: { mbid: string | null; title: string } | null;
  reason?: string | null;
  /** Overrides "Album by Artist". */
  message?: string;
}

/**
 * Tells Discord and generic webhooks about downloads (imported, failed, or
 * blocked, one message each) and about releases (a monitored artist's album
 * appearing that was not there before). Sending never blocks anything else: it runs in the
 * background, retries a few times, and records every attempt.
 */
export class Notifier {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** One send at a time per channel, so a burst does not trip Discord's rate limit. */
  private readonly lanes = new Map<ChannelKind, Promise<void>>();
  private releaseTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly log: FastifyBaseLogger,
    private readonly options: NotifierOptions = {},
  ) {}

  start() {
    // Retries do not survive a restart; say so rather than leave them "retrying" forever.
    try {
      this.db
        .update(deliveries)
        .set({ status: 'failed', error: 'Offbeat restarted before the retry', updatedAt: new Date() })
        .where(eq(deliveries.status, 'retrying'))
        .run();
    } catch (error) {
      this.log.warn({ err: error }, 'Could not tidy up notification deliveries');
    }
    const every = this.options.releaseCheckMs === undefined ? RELEASE_CHECK_MS : this.options.releaseCheckMs;
    if (every) {
      const check = () => {
        try {
          this.checkNewReleases();
          recordJob(this.db, 'release-check', null);
        } catch (error) {
          this.log.warn({ err: error }, 'Could not check for new releases');
        }
      };
      check();
      this.releaseTimer = setInterval(check, every);
      this.releaseTimer.unref();
    }
  }

  stop() {
    if (this.releaseTimer) clearInterval(this.releaseTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  load(): NotificationSettings {
    return this.settings.get(SETTINGS, notificationSettingsSchema) ?? { publicUrl: null, discord: null, webhook: null };
  }

  save(value: NotificationSettings) {
    this.settings.set(SETTINGS, value, { encrypted: true });
  }

  private state() {
    return this.settings.get(STATE, stateSchema) ?? { knownAlbums: null };
  }

  private setState(change: Partial<z.infer<typeof stateSchema>>) {
    this.settings.set(STATE, { ...this.state(), ...change }, { encrypted: false });
  }

  // Sources --------------------------------------------------------------------

  /** A download was imported, failed, or could not be imported. Each comes in once. */
  noticeDownload(event: DownloadEvent) {
    if (event.type === 'changed') return;
    const { download } = event;
    const subject: Subject = {
      artist: { mbid: download.artistMbid, name: download.artistName },
      album: { mbid: download.albumMbid, title: download.albumTitle },
    };
    if (event.type === 'imported') this.notify('album-imported', subject);
    else if (event.type === 'failed') this.notify('download-failed', { ...subject, reason: event.reason });
    else this.notify('import-blocked', { ...subject, reason: sentences(event.reasons) });
  }

  /**
   * New releases: artists get albums when their metadata is refreshed. Albums that came out in
   * the last week, or are due in the next 90 days, are looked at every 15 minutes; one that was
   * not there before is news when its artist is monitored. The first check only records what is
   * there, and an artist's albums do not count during its first day in the library, so neither
   * a first start nor adding an artist sends a flood.
   */
  checkNewReleases(now = new Date()) {
    const from = new Date(now.getTime() - RECENT_MS);
    const until = new Date(now.getTime() + AHEAD_MS).toISOString().slice(0, 10);
    const albums = this.db
      .select({ album: musicAlbums, artist: musicArtists })
      .from(musicAlbums)
      .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
      // As text, "2026" and "2026-05" sort before every day in them, so those are checked again below.
      .where(and(gte(musicAlbums.releaseDate, from.toISOString().slice(0, 4)), lte(musicAlbums.releaseDate, until)))
      .orderBy(musicAlbums.releaseDate)
      .all()
      .filter(({ album }) => releaseEnd(album.releaseDate!) > from.getTime());
    const { knownAlbums } = this.state();
    this.setState({ knownAlbums: albums.map(({ album }) => album.mbid) });
    if (knownAlbums === null) return;
    const known = new Set(knownAlbums);
    for (const { album, artist } of albums) {
      if (known.has(album.mbid) || !artist.monitored) continue;
      if (now.getTime() - artist.addedAt.getTime() < NEW_ARTIST_GRACE_MS) continue;
      this.notify('new-release', {
        artist: { mbid: artist.mbid, name: artist.name },
        album: { mbid: album.mbid, title: album.title },
        message: `${album.title} by ${artist.name}, ${releaseWhen(album.releaseDate!, now)}`,
      });
    }
  }

  // Sending ---------------------------------------------------------------------

  /** Queues a message to every enabled channel that wants this event. Never throws, never waits. */
  notify(kind: NotificationEvent, subject: Subject) {
    const settings = this.load();
    const message = this.message(kind, subject, settings.publicUrl);
    for (const channel of ['discord', 'webhook'] as const) {
      const config = settings[channel];
      if (!config?.enabled || !config.events.includes(kind)) continue;
      const row = this.db
        .insert(deliveries)
        .values({ channel, event: kind, title: message.payload.title, message: message.payload.message, status: 'retrying', attempts: 0 })
        .returning({ id: deliveries.id })
        .get();
      this.enqueue(channel, row.id, message, 0);
    }
    this.prune();
  }

  /** Send Test: one attempt, answered straight away, and recorded. */
  async sendTest(channel: ChannelKind): Promise<DeliveryResult> {
    const settings = this.load();
    const config = settings[channel];
    if (!config) throw new Error('Set up this channel first');
    const message = this.message('test', {
      artist: null,
      album: null,
      message: 'Offbeat can reach this channel',
    }, settings.publicUrl);
    const row = this.db
      .insert(deliveries)
      .values({ channel, event: 'test', title: message.payload.title, message: message.payload.message, status: 'retrying', attempts: 1 })
      .returning({ id: deliveries.id })
      .get();
    let error: string | null = null;
    try {
      await this.send(channel, message);
    } catch (e) {
      error = e instanceof Error ? e.message : 'The test failed';
    }
    this.finish(row.id, error ? 'failed' : 'delivered', 1, error);
    const outcome: DeliveryResult = { ok: !error, at: new Date().toISOString(), error };
    const latest = this.load();
    if (latest[channel]) this.save({ ...latest, [channel]: { ...latest[channel]!, lastTest: outcome } });
    return outcome;
  }

  recent(limit = 30): Delivery[] {
    return this.db
      .select()
      .from(deliveries)
      .orderBy(desc(deliveries.id))
      .limit(limit)
      .all()
      .map((d) => ({
        id: d.id,
        channel: d.channel,
        event: d.event as Delivery['event'],
        title: d.title,
        message: d.message,
        status: d.status,
        attempts: d.attempts,
        error: d.error,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      }));
  }

  private enqueue(channel: ChannelKind, id: number, message: Message, attempts: number) {
    const previous = this.lanes.get(channel) ?? Promise.resolve();
    const next = previous.then(() => this.attempt(channel, id, message, attempts)).catch(() => undefined);
    this.lanes.set(channel, next);
  }

  private async attempt(channel: ChannelKind, id: number, message: Message, before: number) {
    const attempts = before + 1;
    try {
      await this.send(channel, message);
      this.finish(id, 'delivered', attempts, null);
    } catch (error) {
      const why = error instanceof Error ? error.message : 'Could not send';
      const delays = this.options.retryDelaysMs ?? DEFAULT_RETRIES_MS;
      if (error instanceof PermanentError || !(error instanceof RetryableError) || attempts > delays.length) {
        this.finish(id, 'failed', attempts, why);
        this.log.warn({ channel, event: message.payload.event, err: why }, 'Notification not delivered');
        return;
      }
      this.finish(id, 'retrying', attempts, why);
      const wait = error.retryAfterMs ?? delays[attempts - 1]!;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.enqueue(channel, id, message, attempts);
      }, wait);
      timer.unref();
      this.timers.add(timer);
    }
  }

  private async send(channel: ChannelKind, message: Message) {
    const config = this.load()[channel];
    if (!config) throw new PermanentError('This channel was removed');
    if (channel === 'discord') await sendDiscord(config.url, message);
    else await sendWebhook(config.url, (config as NonNullable<NotificationSettings['webhook']>).secret, message);
  }

  private finish(id: number, status: Delivery['status'], attempts: number, error: string | null) {
    this.db.update(deliveries).set({ status, attempts, error, updatedAt: new Date() }).where(eq(deliveries.id, id)).run();
  }

  private prune() {
    const cutoff = this.db.select({ id: deliveries.id }).from(deliveries).orderBy(desc(deliveries.id)).limit(1).offset(KEEP_DELIVERIES).get();
    if (cutoff) this.db.delete(deliveries).where(lt(deliveries.id, cutoff.id + 1)).run();
  }

  private message(kind: NotificationEvent | 'test', subject: Subject, publicUrl: string | null): Message {
    const base = publicUrl?.replace(/\/+$/, '') ?? null;
    const link = !base
      ? null
      : subject.album?.mbid
        ? `${base}/album/${subject.album.mbid}`
        : subject.artist?.mbid
          ? `${base}/artist/${subject.artist.mbid}`
          : kind === 'test'
            ? base
            : null;
    const text =
      subject.message ??
      (subject.album && subject.artist ? `${subject.album.title} by ${subject.artist.name}` : (subject.album?.title ?? subject.artist?.name ?? ''));
    const payload: WebhookPayload = {
      version: 1,
      event: kind,
      title: TITLES[kind],
      message: text,
      url: link,
      artist: subject.artist,
      album: subject.album,
      reason: subject.reason ?? null,
      occurredAt: new Date().toISOString(),
    };
    return { payload };
  }
}

/** When a release date is over: the end of its day, month, or year, whichever it names. */
function releaseEnd(date: string): number {
  const start = releaseTime(date);
  if (start === null) return 0;
  const end = new Date(start);
  if (date.length === 4) end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (date.length === 7) end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + 1);
  return end.getTime();
}

function releaseWhen(date: string, now: Date): string {
  const day = new Date(date).toLocaleDateString('en-US', {
    // Only as exact as MusicBrainz is.
    ...(date.length > 7 ? { day: 'numeric' } : {}),
    ...(date.length > 4 ? { month: 'long' } : {}),
    year: 'numeric',
    timeZone: 'UTC',
  });
  // Without a day, it is only surely out once that month or year is over.
  const out = date.length > 7 ? Date.parse(date) <= now.getTime() : releaseEnd(date) <= now.getTime();
  return `${out ? 'out' : 'due'} ${day}`;
}
