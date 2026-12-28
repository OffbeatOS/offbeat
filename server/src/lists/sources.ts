import type { ListPeriod } from '@offbeat/shared';
import Bottleneck from 'bottleneck';
import type { SourceCache } from '../discovery/source-cache.js';
import type { LastfmAlbum, LastfmClient, LastfmPeriod } from '../integrations/lastfm/client.js';
import type { ListenBrainzClient, ListenBrainzRange } from '../integrations/listenbrainz/client.js';
import { type MusicBrainzClient, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { ListProblem, fetchList } from './address.js';
import { MAX_ENTRIES, parsePlain } from './plain.js';
import type { StoredSource } from './stored.js';

/** Something on a list, as its source has it. */
export interface Entry {
  kind: 'artist' | 'album';
  /** Certain. For an album, the release group. */
  mbid: string | null;
  /** An edition of the album. */
  releaseMbid?: string | null;
  /** What Last.fm says the artist's MBID is, which is sometimes another artist of the same name. */
  hint?: string | null;
  /** Empty when only an id is known. */
  name: string;
  artistName: string | null;
  artistMbid?: string | null;
}

const HOUR = 60 * 60 * 1000;
/** Shared with Discover, whose copy may be a day old: someone who just made a list wants it to be current. */
const FRESH_MS = HOUR;
const SIZE = 100;
const LASTFM_PERIOD: Record<ListPeriod, LastfmPeriod> = { week: '7day', month: '1month', year: '12month', all: 'overall' };
const RANGE: Record<ListPeriod, ListenBrainzRange> = { week: 'week', month: 'month', year: 'year', all: 'all_time' };

export interface ListClients {
  lastfm: () => LastfmClient | null;
  listenbrainz: ListenBrainzClient;
  musicbrainz: MusicBrainzClient;
}

const lastfmArtist = (artist: { mbid: string | null; name: string }): Entry => ({ kind: 'artist', mbid: null, hint: artist.mbid, name: artist.name, artistName: null });
const lastfmAlbum = (album: LastfmAlbum): Entry => ({ kind: 'album', mbid: null, name: album.name, artistName: album.artist.name });

/** Reads what is on a list right now. */
export class ListSources {
  private readonly addresses = new Bottleneck({ maxConcurrent: 1, minTime: 1000 });

  constructor(
    private readonly clients: ListClients,
    private readonly cache: SourceCache,
    private readonly timeoutMs?: number,
  ) {}

  /** `interactive` when someone is waiting for it. */
  async read(source: StoredSource, { interactive = false } = {}): Promise<Entry[]> {
    const { listenbrainz } = this.clients;
    const musicbrainz = interactive ? this.clients.musicbrainz : this.clients.musicbrainz.background;
    switch (source.kind) {
      case 'lastfm-user':
      case 'lastfm-tag':
      case 'lastfm-chart':
        return this.lastfm(source);
      case 'listenbrainz-user': {
        const { username, period } = source;
        const found =
          source.items === 'artists'
            ? (await this.top(period === 'all' ? `lb:top:${username}` : `lb:top:${username}:${period}`, () => listenbrainz.userTopArtists(username, SIZE, RANGE[period]))).map(
                (a): Entry => ({ kind: 'artist', mbid: a.mbid, name: a.name, artistName: null }),
              )
            : (await this.top(`lb:albums:${username}:${period}`, () => listenbrainz.userTopAlbums(username, RANGE[period], SIZE))).map((a): Entry => ({ kind: 'album', ...a }));
        // No stats and no such user look the same there.
        if (!found.length && (await listenbrainz.listenCount(username)) === null) throw new ListProblem('ListenBrainz has no user with that name');
        return found;
      }
      case 'listenbrainz-playlist': {
        const tracks = await listenbrainz.playlist(source.playlist);
        if (!tracks) throw new ListProblem('ListenBrainz has no public playlist at that address');
        if (source.items === 'artists') {
          return once(
            tracks.flatMap((t): Entry[] =>
              t.artists.length
                ? t.artists.map((a) => ({ kind: 'artist', mbid: a.mbid, name: a.name, artistName: null }))
                : t.artistName
                  ? [{ kind: 'artist', mbid: null, name: t.artistName, artistName: null }]
                  : [],
            ),
          );
        }
        return once(tracks.flatMap((t): Entry[] => (t.album ? [{ kind: 'album', mbid: null, releaseMbid: t.releaseMbid, name: t.album, artistName: t.artistName || null }] : [])));
      }
      case 'musicbrainz-collection':
      case 'musicbrainz-series': {
        const isSeries = source.kind === 'musicbrainz-series';
        try {
          const listed = isSeries ? await musicbrainz.series(source.series, FRESH_MS) : await musicbrainz.collection(source.collection, FRESH_MS);
          return once([
            ...listed.artists.map((a): Entry => ({ kind: 'artist', mbid: a.mbid, name: a.name, artistName: null })),
            ...listed.groups.map((g): Entry => {
              const artist = g['artist-credit']?.[0]?.artist;
              return { kind: 'album', mbid: g.id, name: g.title, artistName: artist?.name ?? null, artistMbid: artist?.id ?? null };
            }),
            ...listed.releases.map((releaseMbid): Entry => ({ kind: 'album', mbid: null, releaseMbid, name: '', artistName: null })),
          ]);
        } catch (error) {
          if (error instanceof MusicBrainzNotFound) throw new ListProblem(`MusicBrainz has no public ${isSeries ? 'series' : 'collection'} at that address`);
          throw error;
        }
      }
      case 'address': {
        const text = await this.addresses.schedule(() => fetchList(source.url, { timeoutMs: this.timeoutMs }));
        return once(parsePlain(text, source.items));
      }
      case 'text':
        return once(parsePlain(source.text, source.items));
    }
  }

  private async lastfm(source: Extract<StoredSource, { kind: `lastfm-${string}` }>): Promise<Entry[]> {
    const lastfm = this.clients.lastfm();
    if (!lastfm) throw new ListProblem('Connect Last.fm in Settings, Integrations first');
    if (source.kind === 'lastfm-chart') return (await this.top('lf:chart', () => lastfm.chartTopArtists(SIZE))).map(lastfmArtist);
    if (source.kind === 'lastfm-tag') {
      const tag = source.tag.toLowerCase();
      return source.items === 'artists'
        ? (await this.top(`lf:tag:artists:${tag}`, () => lastfm.tagTopArtists(tag, SIZE))).map(lastfmArtist)
        : (await this.top(`lf:tag:albums:${tag}`, () => lastfm.tagTopAlbums(tag, SIZE))).map(lastfmAlbum);
    }
    const { username, period } = source;
    const user = async <T>(read: () => Promise<T[]>): Promise<T[]> => {
      // Asked first: Last.fm's answers about users it does not know differ from call to call.
      if (!(await lastfm.user(username))) throw new ListProblem('Last.fm has no user with that name');
      return read();
    };
    if (source.items === 'loved') return (await this.top(`lf:loved:${username}`, () => user(() => lastfm.userLovedArtists(username)))).map(lastfmArtist);
    if (source.items === 'albums') {
      return (await this.top(`lf:albums:${username}:${period}`, () => user(() => lastfm.userTopAlbums(username, LASTFM_PERIOD[period], SIZE)))).map(lastfmAlbum);
    }
    const key = period === 'all' ? `lf:top:${username}` : `lf:top:${username}:${period}`;
    return (await this.top(key, () => user(() => lastfm.userTopArtists(username, SIZE, LASTFM_PERIOD[period])))).map(lastfmArtist);
  }

  private top<T>(key: string, fetch: () => Promise<T[]>): Promise<T[]> {
    return this.cache.get(key, FRESH_MS, fetch);
  }
}

/** Each entry once, and not more than a list may hold. */
function once(entries: Entry[]): Entry[] {
  const id = (e: Entry) => [e.kind, e.mbid ?? e.releaseMbid ?? [e.artistName, e.name].join('\n').toLowerCase()].join(':');
  return [...new Map(entries.map((e) => [id(e), e])).values()].slice(0, MAX_ENTRIES);
}
