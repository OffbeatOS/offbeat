import Bottleneck from 'bottleneck';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/index.js';
import { musicbrainzCache } from '../../db/schema.js';
import { USER_AGENT } from '../../version.js';
import { fetchBuffered } from '../http.js';
import { type MbEdition, pickEdition } from './editions.js';

export const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2';
const FRESH_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;
/** MusicBrainz turns requests away when it is busy, so a new one is worth asking for again. */
const ATTEMPTS = 3;
/** It says to come back after a second, which is when the next turn is. Somebody waiting gets that many turns. */
const ATTEMPTS_WAITING = 6;
/** Most release groups loaded for one artist: classical composers have tens of thousands. */
const MAX_RELEASE_GROUPS = 5000;
/** Lower goes first. */
const INTERACTIVE = 3;
const BACKGROUND = 7;

export class MusicBrainzError extends Error {}
class MusicBrainzBusy extends MusicBrainzError {}
/** MusicBrainz has no such entity. Any other MusicBrainzError is worth trying again later. */
export class MusicBrainzNotFound extends MusicBrainzError {}
/** MusicBrainz has it, but it is nothing Offbeat can use. */
export class MusicBrainzUnusable extends MusicBrainzError {}

const artistMatchSchema = z.object({
  id: z.string(),
  name: z.string(),
  disambiguation: z.string().nullish(),
  score: z.number().nullish(),
  tags: z.array(z.object({ name: z.string(), count: z.number() })).nullish(),
});
const artistSearchSchema = z.object({ artists: z.array(artistMatchSchema) });
const artistSchema = z.object({
  id: z.string(),
  name: z.string(),
  'sort-name': z.string().nullish(),
  disambiguation: z.string().nullish(),
  genres: z.array(z.object({ name: z.string(), count: z.number() })).nullish(),
  aliases: z.array(z.object({ name: z.string(), type: z.string().nullish() })).nullish(),
  relations: z.array(z.object({ type: z.string().nullish(), url: z.object({ resource: z.string() }).nullish() })).nullish(),
});

const releaseGroupSchema = z.object({
  id: z.string(),
  title: z.string(),
  'primary-type': z.string().nullish(),
  'secondary-types': z.array(z.string()).nullish(),
  'first-release-date': z.string().nullish(),
  'artist-credit': z
    .array(z.object({ name: z.string(), joinphrase: z.string().nullish(), artist: z.object({ id: z.string(), name: z.string() }) }))
    .nullish(),
  /** In search results: how sure the match is, and how many releases the group has. */
  score: z.number().nullish(),
  count: z.number().nullish(),
});
export type MbReleaseGroup = z.infer<typeof releaseGroupSchema>;

const editionSchema = z.object({
  id: z.string(),
  date: z.string().nullish(),
  status: z.string().nullish(),
  media: z.array(z.object({ format: z.string().nullish(), 'track-count': z.number().nullish() })).nullish(),
});
const releaseGroupDetailSchema = releaseGroupSchema.extend({
  genres: z.array(z.object({ name: z.string(), count: z.number() })).nullish(),
  releases: z.array(editionSchema).nullish(),
});
export type MbReleaseGroupDetail = z.infer<typeof releaseGroupDetailSchema>;
/** Releases listed inside a release group: past this many there may be more. */
const LISTED_RELEASES = 25;

const browseSchema = z.object({
  'release-group-count': z.number(),
  'release-groups': z.array(releaseGroupSchema),
});
const releaseGroupSearchSchema = z.object({ 'release-groups': z.array(releaseGroupSchema) });
const releaseBrowseSchema = z.object({ releases: z.array(editionSchema) });
const releaseSchema = z.object({
  id: z.string(),
  date: z.string().nullish(),
  status: z.string().nullish(),
  'release-group': z.object({ id: z.string() }).nullish(),
  media: z
    .array(
      z.object({
        position: z.number().nullish(),
        format: z.string().nullish(),
        tracks: z
          .array(
            z.object({
              position: z.number().nullish(),
              number: z.string().nullish(),
              title: z.string(),
              length: z.number().nullish(),
              recording: z.object({ id: z.string(), length: z.number().nullish(), video: z.boolean().nullish() }).nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
});
const releaseTracksSchema = z.object({ 'release-count': z.number(), releases: z.array(releaseSchema) });
const collectionSchema = z.object({ name: z.string(), 'entity-type': z.string() });
const artistBrowseSchema = z.object({ 'artist-count': z.number(), artists: z.array(z.object({ id: z.string(), name: z.string() })) });
const collectedReleasesSchema = z.object({ 'release-count': z.number(), releases: z.array(z.object({ 'release-group': releaseGroupSchema.nullish() })) });
const seriesSchema = z.object({
  type: z.string().nullish(),
  relations: z
    .array(
      z.object({
        type: z.string().nullish(),
        artist: z.object({ id: z.string(), name: z.string() }).nullish(),
        release_group: releaseGroupSchema.nullish(),
        release: z.object({ id: z.string() }).nullish(),
      }),
    )
    .nullish(),
});
const groupsOfReleasesSchema = z.object({
  'release-groups': z.array(releaseGroupSchema.extend({ releases: z.array(z.object({ id: z.string() })).nullish() })),
});
/** Most of a collection that is read, a hundred at a time. */
const MAX_COLLECTED = 1000;

/** What a collection or series holds. Release ids still have to be turned into albums (`releaseGroupsOfReleases`). */
export interface MbListed {
  artists: { mbid: string; name: string }[];
  groups: MbReleaseGroup[];
  releases: string[];
}

/** Most pages of releases with tracks read for one album. MusicBrainz cuts a page off at about 500 tracks. */
const MAX_TRACK_PAGES = 5;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MbArtistMatch {
  mbid: string;
  name: string;
  disambiguation: string | null;
  /** How sure the search is, 0 to 100. */
  score: number;
  /** Free-form tags, most votes first. */
  tags: { name: string; count: number }[];
}

export interface MbArtist extends Omit<MbArtistMatch, 'score' | 'tags'> {
  sortName: string;
  /** From MusicBrainz's curated list (not free-form tags), most votes first. */
  genres: { name: string; count: number }[];
  /** Other names the artist goes by. */
  aliases: string[];
  links: { type: string; url: string }[];
}

export interface MbTrack {
  /** As shown: the number as printed, after the disc's when there are several ("2-5"). */
  position: string;
  title: string;
  durationMs: number | null;
}

export interface MbReleaseTrack {
  medium: number;
  /** Order on the medium, from 1. */
  position: number;
  number: string;
  title: string;
  durationMs: number | null;
  recordingMbid: string | null;
}

export interface MbRelease {
  mbid: string;
  releaseGroupMbid: string | null;
  tracks: MbReleaseTrack[];
}

const artistPath = (mbid: string) => `artist/${encodeURIComponent(mbid)}?inc=aliases+genres+url-rels&fmt=json`;
/** Search hints are misspellings, so they are left out. */
const aliasesOf = (artist: z.infer<typeof artistSchema>) => [
  ...new Set((artist.aliases ?? []).filter((a) => a.type !== 'Search hint' && a.type !== 'Legal name').map((a) => a.name)),
];

/** Text as a phrase in a MusicBrainz (Lucene) query. */
const phrase = (text: string) => `"${text.replace(/["\\]/g, ' ').trim()}"`;
/** Text as separate words in a query: operators escaped, and lower case so AND, OR, and NOT are just words. */
const loose = (text: string) => `(${text.toLowerCase().replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, '\\$&').trim()})`;

/** How a track's position is shown, on a release with one disc or several. */
export const trackLabel = (track: { medium: number; number: string }, severalDiscs: boolean) =>
  severalDiscs ? `${track.medium}-${track.number}` : track.number;

/** A question on its way, with everybody who asked it. */
interface Question {
  path: string;
  /** Of whoever is in the most hurry. */
  priority: number;
  /** One for each who asked: null for those who wait whatever happens. */
  signals: (AbortSignal | null)[];
  answer: Promise<unknown>;
}

/**
 * MusicBrainz, within its rules: one request per second (shared by every
 * caller), a descriptive User-Agent, and an aggressive cache. A failed
 * request falls back to a stale cached copy when there is one, and somebody who is waiting gets
 * that copy at once while a new one is fetched.
 */
export class MusicBrainzClient {
  private readonly limiter: Bottleneck;
  private readonly inFlight = new Map<string, Question>();
  /** Questions that wait for a turn. Turns are not tied to one, so one that is given up holds up nobody. */
  private readonly waiting: { question: Question; run: () => Promise<void>; drop: (error: Error) => void }[] = [];
  private priority = INTERACTIVE;
  private signal: AbortSignal | null = null;

  constructor(
    private readonly db: Db,
    private readonly log: FastifyBaseLogger,
    private readonly baseUrl = MUSICBRAINZ_URL,
    private readonly minTimeMs = 1100,
  ) {
    this.limiter = new Bottleneck({ maxConcurrent: 1, minTime: minTimeMs });
  }

  /**
   * The same client (one limiter, one cache) for work nobody is waiting for,
   * such as refreshes and scans: any other request goes first.
   */
  get background(): MusicBrainzClient {
    const view = Object.create(this) as MusicBrainzClient;
    view.priority = BACKGROUND;
    return view;
  }

  /** The same client for somebody who may leave: what only they asked for is not asked any more then. */
  until(signal: AbortSignal | undefined): MusicBrainzClient {
    const view = Object.create(this) as MusicBrainzClient;
    view.signal = signal ?? null;
    return view;
  }

  /**
   * An artist's release groups, without those that only have promotional or
   * bootleg releases. `albumsOnly` asks for primary type Album (live albums
   * and compilations included): usually one page instead of several for a big
   * artist, each page a second of rate limit. `firstPageOnly` stops at 100,
   * for callers that only need a sample. `maxAgeMs` asks for a fresher list
   * than the cache would give.
   */
  async releaseGroups(artistMbid: string, { albumsOnly = false, firstPageOnly = false, maxAgeMs = FRESH_FOR_MS } = {}): Promise<MbReleaseGroup[]> {
    const all: MbReleaseGroup[] = [];
    const type = albumsOnly ? '&type=album' : '';
    for (let offset = 0; offset < (firstPageOnly ? 100 : MAX_RELEASE_GROUPS); offset += 100) {
      const page = await this.get(
        `release-group?artist=${encodeURIComponent(artistMbid)}${type}&inc=artist-credits&release-group-status=website-default&limit=100&offset=${offset}&fmt=json`,
        browseSchema,
        maxAgeMs,
      );
      all.push(...page['release-groups']);
      if (all.length >= page['release-group-count'] || page['release-groups'].length === 0) break;
    }
    return all;
  }

  /**
   * Release groups by MBID, up to 40 in one request (a search on their ids),
   * for their types and dates. Ones MusicBrainz does not return are left out.
   */
  async releaseGroupsById(mbids: string[]): Promise<MbReleaseGroup[]> {
    const found: MbReleaseGroup[] = [];
    for (const batch of batches(mbids)) {
      const query = encodeURIComponent(`rgid:(${batch.join(' OR ')})`);
      const result = await this.get(`release-group?query=${query}&limit=100&fmt=json`, releaseGroupSearchSchema);
      found.push(...result['release-groups'].filter((g) => batch.includes(g.id)));
    }
    return found;
  }

  /** Release groups whose title is, or is close to, what was typed, or that hold both an artist's and an album's name. */
  async searchReleaseGroups(text: string): Promise<MbReleaseGroup[]> {
    const query = `releasegroup:${phrase(text)} OR (releasegroup:${loose(text)} AND artist:${loose(text)})`;
    return (await this.get(`release-group?query=${encodeURIComponent(query)}&limit=100&fmt=json`, releaseGroupSearchSchema))['release-groups'];
  }

  /** Release groups by an artist with a title. `exact` keeps each one's words together and in order. */
  async findReleaseGroups(artist: string, title: string, { exact = true } = {}): Promise<MbReleaseGroup[]> {
    const as = exact ? phrase : loose;
    const query = `releasegroup:${as(title)} AND artist:${as(artist)}`;
    return (await this.get(`release-group?query=${encodeURIComponent(query)}&limit=25&fmt=json`, releaseGroupSearchSchema))['release-groups'];
  }

  async releaseGroup(mbid: string): Promise<MbReleaseGroupDetail> {
    return this.get(`release-group/${encodeURIComponent(mbid)}?inc=artist-credits+genres+releases+media&fmt=json`, releaseGroupDetailSchema);
  }

  async artist(mbid: string): Promise<MbArtist> {
    const found = await this.get(artistPath(mbid), artistSchema);
    return {
      mbid: found.id,
      name: found.name,
      sortName: found['sort-name'] || found.name,
      disambiguation: found.disambiguation || null,
      genres: [...(found.genres ?? [])].sort((a, b) => b.count - a.count),
      aliases: aliasesOf(found),
      links: (found.relations ?? []).flatMap((r) => (r.type && r.url ? [{ type: r.type, url: r.url.resource }] : [])),
    };
  }

  /** An artist's genres, most votes first. Unknown artists have none. */
  async artistGenres(mbid: string): Promise<{ name: string; count: number }[]> {
    try {
      return (await this.artist(mbid)).genres;
    } catch (error) {
      if (error instanceof MusicBrainzNotFound) return [];
      throw error;
    }
  }

  async artistAliases(mbid: string): Promise<string[]> {
    return (await this.artist(mbid)).aliases;
  }

  /** An artist's other names if they were ever loaded, however long ago. Never makes a request. */
  knownAliases(mbid: string): string[] {
    const row = this.db.select().from(musicbrainzCache).where(eq(musicbrainzCache.path, artistPath(mbid))).get();
    const cached = row ? artistSchema.safeParse(JSON.parse(row.body)) : null;
    return cached?.success ? aliasesOf(cached.data) : [];
  }

  /** Names of many artists at once, up to 40 in one request. Ones MusicBrainz does not return are left out. */
  async artistsById(mbids: string[]): Promise<MbArtistMatch[]> {
    const found: MbArtistMatch[] = [];
    for (const batch of batches(mbids)) {
      const result = await this.searchFor(`arid:(${batch.join(' OR ')})`, 100);
      found.push(...result.filter((a) => batch.includes(a.mbid)));
    }
    return found;
  }

  /** Artists by name or alias, best match first. */
  searchArtists(name: string, limit = 25): Promise<MbArtistMatch[]> {
    return this.searchFor(loose(name), limit);
  }

  /**
   * Artists tagged with a genre, most relevant first. MusicBrainz genres are
   * tags on its curated list, so this is an artist search on that tag.
   */
  artistsTagged(tag: string, limit = 100): Promise<MbArtistMatch[]> {
    return this.searchFor(`tag:${phrase(tag)}`, limit);
  }

  /** The releases of a release group, for choosing whose track list to use. */
  async editions(releaseGroupMbid: string): Promise<MbEdition[]> {
    let releases = (await this.releaseGroup(releaseGroupMbid)).releases ?? [];
    if (releases.length >= LISTED_RELEASES) {
      const path = `release?release-group=${encodeURIComponent(releaseGroupMbid)}&inc=media&limit=100&fmt=json`;
      releases = (await this.get(path, releaseBrowseSchema)).releases;
    }
    return releases.map((r) => ({
      id: r.id,
      status: r.status ?? null,
      date: r.date || null,
      media: (r.media ?? []).map((m) => ({ format: m.format ?? null, trackCount: m['track-count'] ?? 0 })),
    }));
  }

  /** One release with its tracks. Video discs and videos are left out. */
  async release(mbid: string): Promise<MbRelease> {
    const found = await this.get(`release/${encodeURIComponent(mbid)}?inc=recordings+release-groups&fmt=json`, releaseSchema);
    return { mbid: found.id, releaseGroupMbid: found['release-group']?.id ?? null, tracks: tracksOf(found) };
  }

  /** Every edition of an album with its tracks, official ones first and then by date. */
  async editionsWithTracks(releaseGroupMbid: string): Promise<Pick<MbRelease, 'mbid' | 'tracks'>[]> {
    const all: z.infer<typeof releaseSchema>[] = [];
    for (let page = 0; page < MAX_TRACK_PAGES; page++) {
      const path = `release?release-group=${encodeURIComponent(releaseGroupMbid)}&inc=recordings&limit=100&offset=${all.length}&fmt=json`;
      const found = await this.get(path, releaseTracksSchema);
      all.push(...found.releases);
      if (all.length >= found['release-count'] || found.releases.length === 0) break;
    }
    // No releases can also mean no such album, which this says.
    if (!all.length) await this.releaseGroup(releaseGroupMbid);
    const official = (release: { status?: string | null }) => Number(release.status === 'Official');
    return all
      .sort((a, b) => official(b) - official(a) || (a.date || '9999').localeCompare(b.date || '9999') || a.id.localeCompare(b.id))
      .map((release) => ({ mbid: release.id, tracks: tracksOf(release) }))
      .filter((release) => release.tracks.length > 0);
  }

  /** The release that stands for an album (see pickEdition), or null when MusicBrainz lists no tracks for it. */
  async mainRelease(releaseGroupMbid: string): Promise<MbRelease | null> {
    const edition = pickEdition(await this.editions(releaseGroupMbid));
    return edition ? this.release(edition.id) : null;
  }

  /** An album's track list. */
  async tracks(releaseGroupMbid: string): Promise<MbTrack[]> {
    const tracks = (await this.mainRelease(releaseGroupMbid))?.tracks ?? [];
    const severalDiscs = new Set(tracks.map((t) => t.medium)).size > 1;
    return tracks.map((t) => ({ position: trackLabel(t, severalDiscs), title: t.title, durationMs: t.durationMs }));
  }

  /** What is in a public collection of artists, albums, or releases. */
  async collection(mbid: string, maxAgeMs = FRESH_FOR_MS): Promise<MbListed> {
    const id = encodeURIComponent(mbid);
    const { 'entity-type': holds } = await this.get(`collection/${id}?fmt=json`, collectionSchema, maxAgeMs);
    const listed: MbListed = { artists: [], groups: [], releases: [] };
    const pages = async (read: (paging: string) => Promise<{ got: number; total: number }>) => {
      for (let offset = 0; offset < MAX_COLLECTED; ) {
        const { got, total } = await read(`limit=100&offset=${offset}&fmt=json`);
        offset += got;
        if (!got || offset >= total) return;
      }
    };
    if (holds === 'artist') {
      await pages(async (paging) => {
        const page = await this.get(`artist?collection=${id}&${paging}`, artistBrowseSchema, maxAgeMs);
        listed.artists.push(...page.artists.map((a) => ({ mbid: a.id, name: a.name })));
        return { got: page.artists.length, total: page['artist-count'] };
      });
    } else if (holds === 'release_group' || holds === 'release-group') {
      await pages(async (paging) => {
        const page = await this.get(`release-group?collection=${id}&inc=artist-credits&${paging}`, browseSchema, maxAgeMs);
        listed.groups.push(...page['release-groups']);
        return { got: page['release-groups'].length, total: page['release-group-count'] };
      });
    } else if (holds === 'release') {
      await pages(async (paging) => {
        const page = await this.get(`release?collection=${id}&inc=release-groups+artist-credits&${paging}`, collectedReleasesSchema, maxAgeMs);
        listed.groups.push(...page.releases.flatMap((r) => r['release-group'] ?? []));
        return { got: page.releases.length, total: page['release-count'] };
      });
    } else {
      throw new MusicBrainzUnusable('That collection holds something other than artists, albums, or releases.');
    }
    return listed;
  }

  /** The artists, albums, or releases that are part of a series, in its order. */
  async series(mbid: string, maxAgeMs = FRESH_FOR_MS): Promise<MbListed> {
    const path = `series/${encodeURIComponent(mbid)}?inc=artist-rels+release-group-rels+release-rels+artist-credits&fmt=json`;
    const parts = ((await this.get(path, seriesSchema, maxAgeMs)).relations ?? []).filter((r) => r.type === 'part of');
    return {
      artists: parts.flatMap((p) => (p.artist ? [{ mbid: p.artist.id, name: p.artist.name }] : [])),
      groups: parts.flatMap((p) => p.release_group ?? []),
      releases: parts.flatMap((p) => p.release?.id ?? []),
    };
  }

  /** The album each of these releases is an edition of, by release id. Ones MusicBrainz does not return are left out. */
  async releaseGroupsOfReleases(releaseMbids: string[]): Promise<Map<string, MbReleaseGroup>> {
    const found = new Map<string, MbReleaseGroup>();
    for (const batch of batches(releaseMbids)) {
      const query = encodeURIComponent(`reid:(${batch.join(' OR ')})`);
      const result = await this.get(`release-group?query=${query}&limit=100&fmt=json`, groupsOfReleasesSchema);
      for (const { releases, ...group } of result['release-groups']) {
        for (const release of releases ?? []) if (batch.includes(release.id)) found.set(release.id, group);
      }
    }
    return found;
  }

  private async searchFor(query: string, limit: number): Promise<MbArtistMatch[]> {
    const { artists } = await this.get(`artist?query=${encodeURIComponent(query)}&limit=${limit}&fmt=json`, artistSearchSchema);
    return artists.map((a) => ({
      mbid: a.id,
      name: a.name,
      disambiguation: a.disambiguation || null,
      score: a.score ?? 0,
      tags: (a.tags ?? []).filter((t) => t.count > 0).sort((x, y) => y.count - x.count),
    }));
  }

  private async get<T extends z.ZodType>(path: string, schema: T, maxAgeMs = FRESH_FOR_MS): Promise<z.infer<T>> {
    const row = this.db.select().from(musicbrainzCache).where(eq(musicbrainzCache.path, path)).get();
    const cached = row ? schema.safeParse(JSON.parse(row.body)) : null;
    if (row && cached?.success && Date.now() - row.fetchedAt.getTime() < maxAgeMs) return cached.data;
    // Somebody is waiting, and MusicBrainz can take minutes. A new album shows up the next time they look.
    if (cached?.success && this.priority === INTERACTIVE && maxAgeMs === FRESH_FOR_MS) {
      void this.background.get(path, schema).catch((error: unknown) => {
        // Merged or removed there: whoever looks next is told so.
        if (error instanceof MusicBrainzNotFound) this.db.delete(musicbrainzCache).where(eq(musicbrainzCache.path, path)).run();
        else this.log.debug({ err: error, path }, 'Could not refresh a saved answer');
      }).catch(() => undefined);
      return cached.data;
    }

    // Callers asking for the same thing at once share one request.
    let question = this.inFlight.get(path);
    if (question) {
      question.priority = Math.min(question.priority, this.priority);
      question.signals.push(this.signal);
    } else {
      const asked: Question = { path, priority: this.priority, signals: [this.signal], answer: Promise.resolve() };
      this.inFlight.set(path, asked);
      asked.answer = this.fetch(asked, !!cached?.success).finally(() => this.forget(asked));
      question = asked;
    }
    try {
      return schema.parse(await question.answer);
    } catch (error) {
      if (error instanceof MusicBrainzNotFound) throw error;
      if (cached?.success) {
        this.log.warn({ err: error, path }, 'MusicBrainz failed; serving a stale copy');
        return cached.data;
      }
      if (error instanceof MusicBrainzError) throw error;
      this.log.warn({ err: error, path }, 'MusicBrainz request failed');
      throw new MusicBrainzError('MusicBrainz could not be reached. Try again shortly.');
    }
  }

  private forget(question: Question) {
    if (this.inFlight.get(question.path) === question) this.inFlight.delete(question.path);
  }

  /** Runs `ask` when it is this question's turn: a second after the last, the most urgent first. */
  private inTurn<T>(question: Question, ask: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push({ question, run: () => ask().then(resolve, reject), drop: reject });
      void this.limiter.schedule(async () => {
        this.dropAbandoned();
        const next = this.waiting.reduce<number>((best, w, i) => (best < 0 || w.question.priority < this.waiting[best]!.question.priority ? i : best), -1);
        if (next >= 0) await this.waiting.splice(next, 1)[0]!.run();
      });
    });
  }

  private dropAbandoned() {
    for (const waiting of [...this.waiting]) {
      if (!waiting.question.signals.every((s) => s?.aborted)) continue;
      this.waiting.splice(this.waiting.indexOf(waiting), 1);
      // Whoever asks from here on asks anew.
      this.forget(waiting.question);
      waiting.drop(new MusicBrainzError('Nobody is waiting for this any more'));
    }
  }

  private async fetch(question: Question, hasOld: boolean): Promise<unknown> {
    const { path } = question;
    for (let attempt = 1; ; attempt++) {
      try {
        // Each attempt waits its turn, so asking again stays within the rate limit.
        const body = await this.inTurn(question, () => this.fetchJson(path));
        const row = { body: JSON.stringify(body), fetchedAt: new Date() };
        this.db.insert(musicbrainzCache).values({ path, ...row }).onConflictDoUpdate({ target: musicbrainzCache.path, set: row }).run();
        return body;
      } catch (error) {
        const isWaitedFor = question.priority < BACKGROUND;
        const attempts = hasOld ? 1 : isWaitedFor && error instanceof MusicBrainzBusy ? ATTEMPTS_WAITING : ATTEMPTS;
        if (attempt >= attempts || error instanceof MusicBrainzNotFound || question.signals.every((s) => s?.aborted)) throw error;
        // Nobody minds when background work leaves a busy server alone for a while.
        if (!isWaitedFor) await new Promise((resolve) => setTimeout(resolve, this.minTimeMs * 2 * attempt));
      }
    }
  }

  private async fetchJson(path: string): Promise<unknown> {
    const response = await fetchBuffered(`${this.baseUrl}/${path}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      timeoutMs: TIMEOUT_MS,
    });
    // 400 is how it answers a lookup of something that is not an MBID, as tags can hold.
    const missing = response.status === 404 || (response.status === 400 && !path.includes('?query='));
    if (missing) throw new MusicBrainzNotFound('MusicBrainz has no record of that');
    if (response.status === 503) throw new MusicBrainzBusy('MusicBrainz is busy. Try again shortly.');
    if (!response.ok) throw new MusicBrainzError(`MusicBrainz returned HTTP ${response.status}`);
    return response.json();
  }
}

/** A release's tracks, without video discs and videos. */
function tracksOf(release: z.infer<typeof releaseSchema>): MbReleaseTrack[] {
  const media = release.media ?? [];
  const audio = media.filter((m) => !/dvd(-video)?$|blu-?ray(-r)?$|vhs|laserdisc|video/i.test(m.format ?? ''));
  return (audio.length ? audio : media).flatMap((medium, disc) =>
    (medium.tracks ?? [])
      .filter((t) => !t.recording?.video)
      .map((t, i) => ({
        medium: medium.position ?? disc + 1,
        position: t.position ?? i + 1,
        number: t.number || String(t.position ?? i + 1),
        title: t.title,
        durationMs: t.length ?? t.recording?.length ?? null,
        recordingMbid: t.recording?.id ?? null,
      })),
  );
}

/** Valid MBIDs, each once, 40 at a time: as many as fit in one search. */
function batches(mbids: string[]): string[][] {
  const ids = [...new Set(mbids.filter((m) => MBID.test(m)).map((m) => m.toLowerCase()))];
  return Array.from({ length: Math.ceil(ids.length / 40) }, (_, i) => ids.slice(i * 40, (i + 1) * 40));
}
