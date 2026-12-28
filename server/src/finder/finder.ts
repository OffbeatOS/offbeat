import type { AlbumReleases, FoundRelease } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { createHash } from 'node:crypto';
import { HttpError } from '../api/errors.js';
import { yearOf } from '../catalog/releases.js';
import type { MusicBrainzClient } from '../integrations/musicbrainz/client.js';
import type { ProwlarrClient, ProwlarrRelease } from '../integrations/prowlarr/client.js';
import { type AlbumTarget, byPreference, judge, searchQueries } from './match.js';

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
  releases: Map<string, { found: FoundRelease; source: ProwlarrRelease }>;
}

/** Looks for an album across the indexers in Prowlarr, and judges what they offer. */
export class Finder {
  /** One search at a time per album, so a double click does not spend indexer quota twice. */
  private readonly running = new Map<string, Promise<AlbumReleases>>();

  private readonly offers = new Map<string, Offer>();

  constructor(
    private readonly prowlarr: () => ProwlarrClient | null,
    private readonly canDownload: () => boolean,
    private readonly musicbrainz: MusicBrainzClient,
    private readonly log: FastifyBaseLogger,
  ) {}

  releases(releaseGroupMbid: string): Promise<AlbumReleases> {
    const pending = this.running.get(releaseGroupMbid);
    if (pending) return pending;
    const search = this.search(releaseGroupMbid).finally(() => this.running.delete(releaseGroupMbid));
    this.running.set(releaseGroupMbid, search);
    return search;
  }

  /** The NZB file of a release a recent search found for this album. */
  async nzb(releaseGroupMbid: string, releaseId: string) {
    const prowlarr = this.prowlarr();
    if (!prowlarr) throw new HttpError(409, 'Connect Prowlarr in Settings, Integrations first');
    const offer = this.offers.get(releaseGroupMbid);
    const release = offer && Date.now() - offer.at < OFFER_TTL_MS ? offer.releases.get(releaseId) : undefined;
    if (!offer || !release) throw new HttpError(409, 'Those results are out of date. Search again, then choose a release.');
    if (release.found.protocol !== 'usenet') throw new HttpError(422, 'Only Usenet releases can be downloaded for now, and this is a torrent');
    return { album: offer.album, release: release.found, nzb: await prowlarr.nzb(release.source) };
  }

  private async search(releaseGroupMbid: string): Promise<AlbumReleases> {
    const prowlarr = this.prowlarr();
    if (!prowlarr) throw new HttpError(409, 'Connect Prowlarr in Settings, Integrations first');

    const { target, album } = await this.target(releaseGroupMbid);
    const found: Offer['releases'] = new Map();
    const queries: string[] = [];
    let failure: unknown;
    let answered = false;
    for (const query of searchQueries(target)) {
      queries.push(query);
      try {
        for (const release of await prowlarr.searchAudio(query)) {
          const judged = this.judged(target, release);
          if (judged) found.set(judged.id, { found: judged, source: release });
        }
        answered = true;
      } catch (error) {
        // One spelling failing is no reason to lose what another finds.
        failure = error;
        this.log.warn({ err: error, query }, 'Prowlarr search failed');
        if (!answered) break;
      }
      if ([...found.values()].some(({ found: r }) => r.accepted && r.confidence >= SURE)) break;
    }
    if (!answered && failure) throw failure;
    this.offers.delete(releaseGroupMbid); // so it goes back in as the newest
    this.offers.set(releaseGroupMbid, { at: Date.now(), album, releases: found });
    for (const oldest of this.offers.keys()) {
      if (this.offers.size <= MAX_OFFERS) break;
      this.offers.delete(oldest);
    }
    return {
      queries,
      canDownload: this.canDownload(),
      releases: [...found.values()].map((r) => r.found).sort(byPreference).slice(0, MAX_SHOWN),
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
    const timed = tracks.length > 0 && tracks.every((t) => t.durationMs);
    const target = {
      artist: artist.name,
      // The artist's own name too, when this album credits them as something else.
      aliases: [...new Set([artist.artist.name, ...aliases])].filter((name) => name !== artist.name),
      title: group.title,
      year: yearOf(group['first-release-date']),
      trackCount: tracks.length || null,
      durationMs: timed ? tracks.reduce((sum, t) => sum + t.durationMs!, 0) : null,
    };
    return { target, album: { title: group.title, artistMbid: artist.artist.id, artistName: artist.name } };
  }

  private judged(target: AlbumTarget, release: ProwlarrRelease): FoundRelease | null {
    if (release.protocol !== 'usenet' && release.protocol !== 'torrent') return null;
    const candidate = {
      title: release.title,
      sizeBytes: release.size || null,
      protocol: release.protocol,
      seeders: release.protocol === 'torrent' ? (release.seeders ?? null) : null,
    } as const;
    return {
      // A guid can be an address holding the user's indexer key, so only its hash leaves the server.
      id: createHash('sha256').update(`${release.indexerId}|${release.guid}`).digest('base64url').slice(0, 22),
      ...candidate,
      indexer: release.indexer ?? 'Unknown indexer',
      ageDays: release.age ?? null,
      ...judge(target, candidate),
    };
  }
}
