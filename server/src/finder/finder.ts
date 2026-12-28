import type { AlbumReleases, FoundRelease, ReleaseOptions, ReleaseScore } from '@offbeat/shared';
import { createHash } from 'node:crypto';
import { HttpError } from '../api/errors.js';
import { yearOf } from '../catalog/releases.js';
import type { Indexers } from '../indexers/indexers.js';
import { IndexerError, IndexerLimited, type IndexerPost } from '../indexers/source.js';
import type { MusicBrainzClient } from '../integrations/musicbrainz/client.js';
import { type AlbumTarget, byPreference, judge, searchQueries } from './match.js';
import { dead, mergePosts } from './merge.js';
import { type Scorer, scorer } from './scoring.js';

/** Sure enough of a match to stop trying other spellings (every search spends indexer quota). */
const SURE = 80;
const MAX_SHOWN = 100;
/** How long a search's results can still be downloaded, and for how many albums they are kept. */
const OFFER_TTL_MS = 60 * 60 * 1000;
const MAX_OFFERS = 50;

export interface FoundAlbum {
  title: string;
  artistMbid: string;
  artistName: string;
}

/** What a search found, with the addresses that stay on the server. */
interface Offer {
  at: number;
  album: FoundAlbum;
  /** `copies`: the same post on each indexer that has it, the preferred one first. */
  releases: Map<string, { found: FoundRelease; copies: IndexerPost[] }>;
}

/** Stable for the same post on the same indexer. A guid can be an address holding the user's key, so only its hash leaves the server. */
export const releaseId = (post: Pick<IndexerPost, 'indexerKey' | 'guid'>) =>
  createHash('sha256').update(`${post.indexerKey}|${post.guid}`).digest('base64url').slice(0, 22);

/** Looks for an album across all indexers, and judges what they offer. */
export class Finder {
  /** One search at a time per album, so a double click does not spend indexer quota twice. */
  private readonly running = new Map<string, Promise<AlbumReleases>>();

  private readonly offers = new Map<string, Offer>();
  /** New posts being considered right now. Kept apart, so they never replace results somebody is looking at. */
  private readonly newPosts = new Map<string, Offer>();

  constructor(
    private readonly indexers: Indexers,
    /** What there is a download client for. */
    readonly downloadable: () => FoundRelease['protocol'][],
    private readonly musicbrainz: MusicBrainzClient,
    private readonly options: () => Pick<ReleaseOptions, 'rules' | 'minScore'>,
  ) {}

  releases(releaseGroupMbid: string): Promise<AlbumReleases> {
    const pending = this.running.get(releaseGroupMbid);
    if (pending) return pending;
    const search = this.search(releaseGroupMbid).finally(() => this.running.delete(releaseGroupMbid));
    this.running.set(releaseGroupMbid, search);
    return search;
  }

  /** The file of a release a recent search found for this album, from the first indexer that hands it over. */
  async file(releaseGroupMbid: string, releaseId: string) {
    if (!this.indexers.connected()) throw new HttpError(409, NO_INDEXER);
    const searched = this.offers.get(releaseGroupMbid);
    const offer = [searched && Date.now() - searched.at < OFFER_TTL_MS ? searched : undefined, this.newPosts.get(releaseGroupMbid)].find((o) =>
      o?.releases.has(releaseId),
    );
    const release = offer?.releases.get(releaseId);
    if (!offer || !release) throw new HttpError(409, OUT_OF_DATE);
    // Before the indexer is asked for the file, which counts against its limit.
    if (!this.downloadable().includes(release.found.protocol)) throw new HttpError(422, NO_CLIENT[release.found.protocol]);
    let refused: IndexerError | null = null;
    for (const copy of release.copies) {
      try {
        const file = await this.indexers.file(copy);
        if (file) return { album: offer.album, release: { ...release.found, indexer: copy.indexer }, file };
      } catch (error) {
        if (!(error instanceof IndexerError)) throw error;
        refused ??= error;
      }
    }
    throw refused ?? new HttpError(409, OUT_OF_DATE);
  }

  /**
   * Judges posts that are already here against an album, asking nobody. They can be downloaded
   * for as long as `use` runs.
   */
  async consider<T>(releaseGroupMbid: string, target: AlbumTarget, album: FoundAlbum, posts: IndexerPost[], use: (releases: FoundRelease[]) => Promise<T>): Promise<T> {
    const releases = judged(target, posts, scorer(this.options()));
    this.newPosts.set(releaseGroupMbid, { at: Date.now(), album, releases });
    try {
      return await use(listed(releases));
    } finally {
      this.newPosts.delete(releaseGroupMbid);
    }
  }

  private async search(releaseGroupMbid: string): Promise<AlbumReleases> {
    if (!this.indexers.connected()) throw new HttpError(409, NO_INDEXER);

    const { target, album } = await this.target(releaseGroupMbid);
    const downloadable = this.downloadable();
    const posts = new Map<string, IndexerPost>();
    const queries: string[] = [];
    const answered = new Set<string>();
    const problems = new Map<string, IndexerError>();
    const givenUp = new Set<string>();
    for (const query of searchQueries(target)) {
      const answers = await this.indexers.search(query, givenUp);
      if (!answers.length) break;
      queries.push(query);
      for (const answer of answers) {
        const { key } = answer.source;
        if ('posts' in answer) {
          answered.add(key);
          for (const post of answer.posts) posts.set(releaseId(post), post);
          continue;
        }
        problems.set(key, answer.error);
        // One spelling failing is no reason to lose what another finds, but an indexer that never answered will not now.
        if (!answered.has(key) || answer.error instanceof IndexerLimited) givenUp.add(key);
      }
      // A match nothing here can download is no reason to stop looking for one that can be.
      if ([...posts.values()].some((post) => (!downloadable.length || downloadable.includes(post.protocol)) && sure(target, post))) break;
    }
    const errors = [...problems.values()];
    if (!answered.size && errors.length) {
      throw errors.length === 1 ? errors[0]! : new IndexerError(`None of your indexers could be searched. ${errors.map((e) => sentence(e.message)).join(' ')}`);
    }
    const releases = judged(target, posts.values(), scorer(this.options()));
    this.offers.delete(releaseGroupMbid); // so it goes back in as the newest
    this.offers.set(releaseGroupMbid, { at: Date.now(), album, releases });
    for (const oldest of this.offers.keys()) {
      if (this.offers.size <= MAX_OFFERS) break;
      this.offers.delete(oldest);
    }
    return {
      queries,
      canDownload: downloadable.length > 0,
      downloadable,
      releases: listed(releases).slice(0, MAX_SHOWN),
      ...(errors.length ? { problems: errors.map((e) => sentence(e.message)) } : {}),
    };
  }

  private async target(releaseGroupMbid: string): Promise<{ target: AlbumTarget; album: FoundAlbum }> {
    const group = await this.musicbrainz.releaseGroup(releaseGroupMbid);
    const credits = group['artist-credit'] ?? [];
    const artist = credits[0];
    if (!artist) throw new HttpError(404, 'That release has no artist on MusicBrainz');
    // Helpful, not required: a gap in MusicBrainz must never stop a search.
    const [aliases, tracks] = await Promise.all([
      this.musicbrainz.artistAliases(artist.artist.id).catch(() => []),
      this.musicbrainz.tracks(releaseGroupMbid).catch(() => []),
    ]);
    const target = {
      artist: artist.name,
      // The artist's own name too, when this album credits them as something else.
      aliases: [...new Set([artist.artist.name, ...aliases])].filter((name) => name !== artist.name),
      title: group.title,
      year: yearOf(group['first-release-date']),
      ...lengthOf(tracks),
    };
    return { target, album: { title: group.title, artistMbid: artist.artist.id, artistName: artist.name } };
  }
}

const NO_INDEXER = 'Connect Prowlarr or add an indexer in Settings, Integrations first';
const NO_CLIENT = {
  usenet: 'This is a Usenet release. Connect SABnzbd or NZBGet in Settings, Integrations to download it.',
  torrent: 'This is a torrent. Connect a torrent client in Settings, Integrations to download it.',
};
const OUT_OF_DATE = 'Those results are out of date. Search again, then choose a release.';

const sentence = (text: string) => `${text.replace(/\.$/, '')}.`;

/** How many tracks an album has and how long they are together; null when that is not known of all of them. */
export function lengthOf(tracks: { durationMs: number | null }[]): Pick<AlbumTarget, 'trackCount' | 'durationMs'> {
  const timed = tracks.length > 0 && tracks.every((t) => t.durationMs);
  return { trackCount: tracks.length || null, durationMs: timed ? tracks.reduce((sum, t) => sum + t.durationMs!, 0) : null };
}

/** Whether a post is surely this album. */
export function sure(target: AlbumTarget, post: IndexerPost): boolean {
  const { accepted, confidence } = judge(target, post);
  return accepted && confidence >= SURE;
}

function judged(target: AlbumTarget, posts: Iterable<IndexerPost>, score: Scorer): Offer['releases'] {
  return new Map(
    mergePosts(posts).map((group) => {
      const { copies, score: points } = byScore(group, score);
      const post = copies[0]!;
      const found: FoundRelease = {
        id: releaseId(post),
        title: post.title,
        sizeBytes: post.sizeBytes,
        protocol: post.protocol,
        seeders: post.seeders,
        indexer: post.indexer,
        ageDays: post.ageDays,
        postedAt: post.postedAt === null ? null : new Date(post.postedAt).toISOString(),
        ...judge(target, post),
        ...(points ? { score: points } : {}),
      };
      return [found.id, { found, copies }];
    }),
  );
}

/**
 * A rule can be about one indexer: then its copy goes first or last, and is left out when the
 * rules refuse it and another copy will do.
 */
function byScore(group: IndexerPost[], score: Scorer): { copies: IndexerPost[]; score: ReleaseScore | null } {
  const scored = group.map((post) => ({ post, score: score(post) }));
  const fine = scored.filter((copy) => !copy.score?.refused);
  // The sort is stable, so the preferred indexer stays first among equals.
  const kept = (fine.length ? fine : scored)
    .sort((a, b) => dead(a.post) - dead(b.post) || (b.score?.total ?? 0) - (a.score?.total ?? 0));
  return { copies: kept.map((copy) => copy.post), score: kept[0]!.score };
}

const listed = (releases: Offer['releases']) => [...releases.values()].map((r) => r.found).sort(byPreference);
