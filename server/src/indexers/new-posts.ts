import { eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { HttpError } from '../api/errors.js';
import { yearOf } from '../catalog/releases.js';
import type { Db } from '../db/index.js';
import { jobs, musicAlbums, musicArtists, musicTracks } from '../db/schema.js';
import { type Finder, type FoundAlbum, lengthOf, releaseId, sure } from '../finder/finder.js';
import { type AlbumTarget, judge, nameWords, tellingWords } from '../finder/match.js';
import type { MusicBrainzClient } from '../integrations/musicbrainz/client.js';
import type { AlbumSearches } from '../music/acquisition.js';
import type { Metadata } from '../music/contracts.js';
import { loadLibraryOptions } from '../music/options.js';
import type { SettingsStore } from '../settings/store.js';
import type { Answer, Indexers } from './indexers.js';
import type { IndexerPost } from './source.js';

const MINUTE_MS = 60_000;
const JOB = 'new-posts';

export interface NewPostsOptions {
  /** How often to see whether a check is due; null turns the schedule off (tests). */
  tickMs?: number | null;
  /** Time between checks. */
  everyMs?: number;
}

interface WantedAlbum {
  id: number;
  mbid: string;
  target: AlbumTarget;
  album: FoundAlbum;
}

/**
 * Reads the newest posts of every indexer now and then, and downloads the ones that are a wanted
 * album. One request per indexer covers the whole library, so this finds new releases far sooner
 * than searching album by album could. Posts are matched against the database alone.
 */
export class NewPosts {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly indexers: Indexers,
    private readonly finder: Finder,
    private readonly acquisition: Pick<AlbumSearches, 'ready' | 'due' | 'consider'>,
    private readonly metadata: Pick<Metadata, 'ensureAlbum'>,
    private readonly musicbrainz: Pick<MusicBrainzClient, 'knownAliases'>,
    private readonly log: FastifyBaseLogger,
    private readonly options: NewPostsOptions = {},
  ) {}

  start() {
    const every = this.options.tickMs === undefined ? MINUTE_MS : this.options.tickMs;
    if (every === null) return;
    this.timer = setInterval(() => void this.tick(), every);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** When the last check was, and what went wrong with it. */
  status(): { checkedAt: Date | null; error: string | null } {
    const row = this.db.select().from(jobs).where(eq(jobs.name, JOB)).get();
    return { checkedAt: row?.lastRunAt ?? null, error: row?.error ?? null };
  }

  /** Checks when it is time to. The last run is in the database, so a restart does not check early. */
  async tick(now = Date.now()): Promise<void> {
    if (!loadLibraryOptions(this.settings).searchAutomatically || !this.acquisition.ready()) return;
    const last = this.status().checkedAt?.getTime() ?? 0;
    // A clock that was set back must not stop the checks.
    if (last <= now && now - last < (this.options.everyMs ?? 15 * MINUTE_MS)) return;
    await this.check();
  }

  /** One check. Never throws: trouble ends up in `status()`. */
  check(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // Before asking, so that an answer Offbeat cannot survive is not asked for again right after a restart.
    if (!this.running) this.began();
    return (this.running ??= this.run()
      .then(
        (error) => this.ran(error),
        (error: unknown) => {
          this.log.warn({ err: error }, 'The check for new posts went wrong');
          this.ran('The check for new posts went wrong. See the log.');
        },
      )
      .finally(() => (this.running = null)));
  }

  /** Answers with what to tell the person, or null when all went well. */
  private async run(): Promise<string | null> {
    const answers = await this.indexers.latest();
    const fresh = answers.flatMap((answer) => ('posts' in answer ? this.unseen(answer) : []));
    const { grabbed, unfinished, error } = fresh.length ? await this.take(fresh) : { grabbed: 0, unfinished: new Set<string>(), error: null };
    if (this.stopped) return null;
    // Only now, so that posts are looked at again if Offbeat stopped halfway or could not download.
    for (const answer of answers) {
      if (!('posts' in answer)) continue;
      // A torrent nobody shares yet can come to life.
      const done = answer.posts.filter((post) => !(post.protocol === 'torrent' && post.seeders === 0)).map(releaseId);
      this.indexers.state.remember(answer.source.key, done.filter((id) => !unfinished.has(id)));
    }
    this.log.info({ sources: answers.length, posts: fresh.length, grabbed }, 'Checked for new posts');
    const problems = answers.flatMap((answer) => ('error' in answer ? [answer.error.message] : []));
    return [...problems, ...(error ? [error] : [])].join('\n') || null;
  }

  private unseen({ source, posts }: Extract<Answer, { posts: IndexerPost[] }>): IndexerPost[] {
    const seen = this.indexers.state.seen(source.key);
    const fresh = posts.filter((post) => !seen.has(releaseId(post)));
    if (seen.size && posts.length && fresh.length === posts.length) {
      // Searching album by album still finds what slipped by.
      this.log.info({ source: source.name }, 'More was posted since the last check than an indexer lists; some posts were not seen');
    }
    return fresh;
  }

  /** Downloads what is wanted among these posts. `unfinished` are the ones to look at again next time. */
  private async take(posts: IndexerPost[]): Promise<{ grabbed: number; unfinished: Set<string>; error: string | null }> {
    const matches = match(posts, this.wanted());
    const used = new Set<IndexerPost>();
    const unfinished = new Set<string>();
    let grabbed = 0;
    for (const [i, { album, posts: offered }] of matches.entries()) {
      const left = offered.filter((post) => !used.has(post));
      if (this.stopped) break;
      if (!left.length) continue;
      const target = await this.withLength(album);
      try {
        const became = await this.finder.consider(album.mbid, target, album.album, left, (releases) => this.acquisition.consider(album.id, releases));
        if (became === 'later') for (const post of left) unfinished.add(releaseId(post));
        if (became !== 'sent') continue;
        grabbed++;
        for (const post of offered) used.add(post);
      } catch (error) {
        if (error instanceof HttpError) {
          this.log.info({ albumMbid: album.mbid, reason: error.message }, 'A new post was not downloaded');
          continue;
        }
        // The download client is in trouble, which the next album would only run into as well.
        this.log.warn({ err: error, albumMbid: album.mbid }, 'Could not download a new post');
        const rest = matches.slice(i).flatMap((m) => m.posts).filter((post) => !used.has(post));
        for (const post of rest) unfinished.add(releaseId(post));
        return { grabbed, unfinished, error: 'New posts were found but could not be sent to the download client.' };
      }
    }
    return { grabbed, unfinished, error: null };
  }

  /** Every album a post would be welcome for, most pressing first, as far as the database knows it. */
  private wanted(): WantedAlbum[] {
    const ids = this.acquisition.due(Date.now(), true).map((album) => album.id);
    const found = new Map<number, WantedAlbum>();
    const aliases = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      const tracks = new Map<number, { durationMs: number | null }[]>(batch.map((id) => [id, []]));
      for (const track of this.db
        .select({ albumId: musicTracks.albumId, durationMs: musicTracks.durationMs })
        .from(musicTracks)
        .where(inArray(musicTracks.albumId, batch))
        .all()) {
        tracks.get(track.albumId)!.push(track);
      }
      const rows = this.db
        .select({ album: musicAlbums, artistMbid: musicArtists.mbid, artistName: musicArtists.name })
        .from(musicAlbums)
        .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
        .where(inArray(musicAlbums.id, batch))
        .all();
      for (const { album, artistMbid, artistName } of rows) {
        let names = aliases.get(artistMbid);
        if (!names) aliases.set(artistMbid, (names = this.musicbrainz.knownAliases(artistMbid).filter((name) => name !== artistName)));
        found.set(album.id, {
          id: album.id,
          mbid: album.mbid,
          target: { artist: artistName, aliases: names, title: album.title, year: yearOf(album.releaseDate), ...lengthOf(tracks.get(album.id)!) },
          album: { title: album.title, artistMbid, artistName },
        });
      }
    }
    return ids.flatMap((id) => found.get(id) ?? []);
  }

  /**
   * The album with its length, which tells a whole album from one song of it. Its track list is
   * loaded when it never was: once per album, and only for one that a post already matched.
   */
  private async withLength({ mbid, target }: WantedAlbum): Promise<AlbumTarget> {
    if (target.trackCount !== null) return target;
    try {
      return { ...target, ...lengthOf((await this.metadata.ensureAlbum(mbid)).tracks) };
    } catch (error) {
      this.log.warn({ err: error, albumMbid: mbid }, 'Could not load the tracks of an album before downloading it');
      return target;
    }
  }

  private began() {
    const lastRunAt = new Date();
    this.db.insert(jobs).values({ name: JOB, lastRunAt }).onConflictDoUpdate({ target: jobs.name, set: { lastRunAt } }).run();
  }

  private ran(error: string | null) {
    const now = new Date();
    const row = { lastRunAt: now, error, ...(error ? {} : { lastSuccessAt: now }) };
    this.db.insert(jobs).values({ name: JOB, ...row }).onConflictDoUpdate({ target: jobs.name, set: row }).run();
  }
}

/** Finds the album each post surely is. The order of the albums is kept. */
export function match<T extends { target: AlbumTarget }>(posts: IndexerPost[], albums: T[]): { album: T; posts: IndexerPost[] }[] {
  const words = albums.map((album) => tellingWords(album.target));
  const uses = new Map<string, number>();
  for (const word of words.flat()) uses.set(word, (uses.get(word) ?? 0) + 1);
  // Each album is filed under the rarest word of its title, which keeps the lists short.
  const byWord = new Map<string, T[]>();
  for (const [i, album] of albums.entries()) {
    if (!words[i]!.length) continue;
    const rarest = words[i]!.reduce((a, b) => (uses.get(b)! < uses.get(a)! ? b : a));
    const others = byWord.get(rarest);
    if (others) others.push(album);
    else byWord.set(rarest, [album]);
  }
  const found = new Map<T, IndexerPost[]>();
  for (const post of posts) {
    const fits = [...nameWords(post.title)]
      .flatMap((word) => byWord.get(word) ?? [])
      .filter((album) => sure(album.target, post))
      .map((album) => ({ album, confidence: judge(album.target, post).confidence }));
    // An album and a single can share their name; the year often says which it is.
    const best = Math.max(...fits.map((f) => f.confidence));
    for (const { album } of fits.filter((f) => f.confidence === best)) found.set(album, [...(found.get(album) ?? []), post]);
  }
  return albums.flatMap((album) => (found.has(album) ? [{ album, posts: found.get(album)! }] : []));
}
