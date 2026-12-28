import { type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Stand-ins for the public services the library is built from: MusicBrainz, Deezer, Wikidata, and Wikipedia. */
export interface FakeCatalog {
  musicbrainzUrl: string;
  deezerUrl: string;
  wikidataUrl: string;
  wikipediaUrl: string;
  /** Every request, as `mb/release-group?artist=...` or `deezer/search/artist?q=...`. */
  hits: string[];
  /** Public MusicBrainz collections by id. One of releases holds the albums whose main edition is in it. */
  collections: Map<string, { type: 'artist' | 'release_group' | 'release' | 'recording'; mbids: string[] }>;
  /** Release group series: the albums in them. */
  series: Map<string, string[]>;
  /** While true, that service answers with an error. */
  down: { musicbrainz: boolean; deezer: boolean; wikipedia: boolean };
  close(): Promise<void>;
}

export interface CatalogTrack {
  title: string;
  durationMs: number;
  recordingMbid: string;
}

export interface CatalogEdition {
  mbid: string;
  date: string;
  status?: string;
  format?: string;
  /** Tracks per disc; the album's own tracks on one disc when left out. */
  discs?: CatalogTrack[][];
}

export interface CatalogAlbum {
  mbid: string;
  title: string;
  type: string;
  secondaryTypes?: string[];
  date: string;
  tracks: CatalogTrack[];
  /** One official CD with `tracks` when left out. */
  editions?: CatalogEdition[];
  /** Who it is credited to, when that is not the artist it is listed under. */
  creditedTo?: { mbid: string; name: string };
}

export interface CatalogArtist {
  mbid: string;
  name: string;
  sortName?: string;
  disambiguation?: string;
  genres?: string[];
  albums: CatalogAlbum[];
}

/** `11111111-0000-4000-8000-000000000001` with its second group changed, for ids that belong together. */
const related = (mbid: string, group: string, suffix = '') => {
  const parts = mbid.split('-');
  parts[1] = group;
  if (suffix) parts[4] = parts[4]!.slice(suffix.length) + suffix;
  return parts.join('-');
};

export const track = (albumMbid: string, number: number, title: string, seconds: number): CatalogTrack => ({
  title,
  durationMs: seconds * 1000,
  recordingMbid: related(albumMbid, '000a', String(number).padStart(2, '0')),
});

const album = (mbid: string, title: string, type: string, date: string, tracks: [string, number][]): CatalogAlbum => ({
  mbid,
  title,
  type,
  date,
  tracks: tracks.map(([name, seconds], i) => track(mbid, i + 1, name, seconds)),
});

/** The world the fake knows about. */
export const WORLD: CatalogArtist[] = [
  {
    mbid: '69158f97-4c07-4c4e-baf8-4e4ab1ed666e',
    name: 'Boards of Canada',
    genres: ['idm', 'electronic'],
    albums: [
      album('11111111-0000-4000-8000-000000000001', 'Music Has the Right to Children', 'Album', '1998-04-20', [
        ['Wildlife Analysis', 77],
        ['An Eagle in Your Mind', 383],
        ['Telephasic Workshop', 395],
      ]),
      album('11111111-0000-4000-8000-000000000002', 'Geogaddi', 'Album', '2002-02-18', [
        ['Music Is Math', 321],
        ['1969', 260],
        ['Julie and Candy', 330],
      ]),
      album('11111111-0000-4000-8000-000000000003', 'In a Beautiful Place Out in the Country', 'EP', '2000-11-27', [
        ['Kid for Today', 383],
        ['Amo Bishop Roden', 376],
        ['In a Beautiful Place Out in the Country', 367],
      ]),
    ],
  },
  {
    mbid: '22222222-0000-4000-8000-000000000000',
    name: 'Bibio',
    genres: ['folktronica'],
    albums: [
      album('22222222-0000-4000-8000-000000000001', 'Ambivalence Avenue', 'Album', '2009-06-22', [
        ['Ambivalence Avenue', 236],
        ['Jealous of Roses', 140],
        ['All the Flowers', 88],
      ]),
    ],
  },
];

/** The editions of an album, as `/release` lists them. */
export const editionsOf = (al: CatalogAlbum): CatalogEdition[] => al.editions ?? [{ mbid: related(al.mbid, '000e'), date: al.date }];

export async function startFakeCatalog({ world = WORLD }: { world?: CatalogArtist[] } = {}): Promise<FakeCatalog> {
  const hits: string[] = [];
  const down = { musicbrainz: false, deezer: false, wikipedia: false };
  const collections: FakeCatalog['collections'] = new Map();
  const series: FakeCatalog['series'] = new Map();
  const albums = () => world.flatMap((artist) => artist.albums.map((al) => ({ artist, al })));

  const artistResource = (artist: CatalogArtist) => ({
    id: artist.mbid,
    name: artist.name,
    'sort-name': artist.sortName ?? artist.name,
    disambiguation: artist.disambiguation ?? '',
  });
  const groupResource = ({ artist, al }: { artist: CatalogArtist; al: CatalogAlbum }) => {
    const credit = al.creditedTo ?? artist;
    return {
      id: al.mbid,
      title: al.title,
      'primary-type': al.type,
      'secondary-types': al.secondaryTypes ?? [],
      'first-release-date': al.date,
      'artist-credit': [{ name: credit.name, joinphrase: '', artist: { id: credit.mbid, name: credit.name } }],
    };
  };
  const releaseResource = (al: CatalogAlbum, edition: CatalogEdition, withTracks: boolean) => ({
    id: edition.mbid,
    title: al.title,
    status: edition.status ?? 'Official',
    date: edition.date,
    media: (edition.discs ?? [al.tracks]).map((tracks, disc) => ({
      position: disc + 1,
      format: edition.format ?? 'CD',
      'track-count': tracks.length,
      ...(withTracks
        ? {
            tracks: tracks.map((t, i) => ({
              position: i + 1,
              number: String(i + 1),
              title: t.title,
              length: t.durationMs,
              recording: { id: t.recordingMbid, title: t.title, length: t.durationMs },
            })),
          }
        : {}),
    })),
  });

  function musicbrainz(path: string, params: URLSearchParams, res: ServerResponse) {
    const page = <T>(items: T[]) => {
      const offset = Number(params.get('offset') ?? 0);
      return items.slice(offset, offset + Number(params.get('limit') ?? 25));
    };
    const query = params.get('query');
    const collection = collections.get(params.get('collection') ?? '');
    if (collection) {
      const artists = page(world.filter((a) => collection.mbids.includes(a.mbid)));
      const groups = page(albums().filter((x) => collection.mbids.includes(x.al.mbid))).map(groupResource);
      const count = collection.mbids.length;
      if (path === 'artist') return json(res, 200, { 'artist-count': count, artists: artists.map(artistResource) });
      if (path === 'release-group') return json(res, 200, { 'release-group-count': count, 'release-groups': groups });
      return json(res, 200, { 'release-count': count, releases: groups.map((group) => ({ id: related(group.id, '000e'), 'release-group': group })) });
    }
    const about = collections.get(path.match(/^collection\/(.+)$/)?.[1] ?? '');
    if (about) return json(res, 200, { name: 'A collection', 'entity-type': about.type });
    const parts = series.get(path.match(/^series\/(.+)$/)?.[1] ?? '');
    if (parts) {
      const relations = albums().filter((x) => parts.includes(x.al.mbid)).map((x) => ({ type: 'part of', 'target-type': 'release_group', release_group: groupResource(x) }));
      return json(res, 200, { name: 'A series', type: 'Release group series', relations });
    }
    if (path === 'artist' && query) {
      const found = byIds(query, 'arid', world, (a) => a.mbid) ?? world.filter((a) => alike(a.name, words(query)));
      return json(res, 200, { count: found.length, artists: page(found).map((a) => ({ ...artistResource(a), score: 100 })) });
    }
    const artistId = path.match(/^artist\/(.+)$/)?.[1];
    if (artistId) {
      const artist = world.find((a) => a.mbid === artistId);
      if (!artist) return json(res, 404, { error: 'Not Found' });
      return json(res, 200, {
        ...artistResource(artist),
        aliases: [],
        genres: (artist.genres ?? []).map((name, i) => ({ name, count: 10 - i })),
        relations: [{ type: 'wikidata', url: { resource: `https://www.wikidata.org/wiki/Q${world.indexOf(artist) + 1}` } }],
      });
    }
    if (path === 'release-group' && query) {
      const title = query.match(/releasegroup:\(?"?([^")]+)/)?.[1] ?? '';
      const artist = query.match(/artist(?:name)?:\(?"?([^")]+)/)?.[1] ?? '';
      const found =
        byIds(query, 'rgid', albums(), (x) => x.al.mbid) ??
        albums().filter((x) => alike(x.al.title, words(title)) && (!artist || query.includes(' OR ') || alike(x.artist.name, words(artist))));
      return json(res, 200, { count: found.length, 'release-groups': page(found).map((x) => ({ ...groupResource(x), score: 100, count: editionsOf(x.al).length })) });
    }
    if (path === 'release-group' && params.get('artist')) {
      const type = params.get('type');
      const found = albums().filter((x) => x.artist.mbid === params.get('artist') && (!type || x.al.type.toLowerCase() === type));
      return json(res, 200, { 'release-group-count': found.length, 'release-groups': page(found).map(groupResource) });
    }
    const groupId = path.match(/^release-group\/(.+)$/)?.[1];
    if (groupId) {
      const found = albums().find((x) => x.al.mbid === groupId);
      if (!found) return json(res, 404, { error: 'Not Found' });
      return json(res, 200, {
        ...groupResource(found),
        genres: [],
        releases: editionsOf(found.al).slice(0, 25).map((e) => releaseResource(found.al, e, false)),
      });
    }
    if (path === 'release' && params.get('release-group')) {
      const al = albums().find((x) => x.al.mbid === params.get('release-group'))?.al;
      const editions = al ? editionsOf(al) : [];
      return json(res, 200, { 'release-count': editions.length, releases: page(editions).map((e) => releaseResource(al!, e, (params.get('inc') ?? '').includes('recordings'))) });
    }
    const releaseId = path.match(/^release\/(.+)$/)?.[1];
    for (const { artist, al } of releaseId ? albums() : []) {
      const edition = editionsOf(al).find((e) => e.mbid === releaseId);
      if (edition) return json(res, 200, { ...releaseResource(al, edition, true), 'release-group': groupResource({ artist, al }) });
    }
    return json(res, 404, { error: 'Not Found' });
  }

  /** Every artist is on Deezer once, numbered as in the world, with a photo. */
  function deezer(path: string, params: URLSearchParams, res: ServerResponse) {
    if (path === 'search/artist') {
      const wanted = words(params.get('q') ?? '');
      return json(res, 200, {
        data: world.flatMap((a, i) => {
          const picture = (size: number) => `https://cdn-images.dzcdn.net/images/artist/${i + 1}/${size}x${size}.jpg`;
          return alike(a.name, wanted) ? [{ id: i + 1, name: a.name, nb_fan: 100, picture_big: picture(500), picture_xl: picture(1000) }] : [];
        }),
      });
    }
    const id = path.match(/^artist\/(\d+)\/albums$/)?.[1];
    if (id) return json(res, 200, { data: (world[Number(id) - 1]?.albums ?? []).map((al, i) => ({ id: i + 1, title: al.title })) });
    return json(res, 200, { error: { type: 'DataException', message: 'no data', code: 800 } });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const [service, ...rest] = url.pathname.slice(1).split('/');
    const path = rest.join('/');
    hits.push(`${service}/${path}${url.search}`);
    // MusicBrainz and Wikimedia both turn away clients that do not say who they are.
    if (!req.headers['user-agent']?.startsWith('Offbeat/')) return json(res, 403, {});
    if (service === 'mb') return down.musicbrainz ? json(res, 503, {}) : musicbrainz(path, url.searchParams, res);
    if (service === 'deezer') return down.deezer ? json(res, 500, {}) : deezer(path, url.searchParams, res);
    if (down.wikipedia) return json(res, 500, {});
    if (service === 'wikidata') {
      const id = url.searchParams.get('ids') ?? '';
      const artist = world[Number(id.slice(1)) - 1];
      return json(res, 200, { entities: { [id]: { sitelinks: artist ? { enwiki: { title: artist.name } } : {} } } });
    }
    if (service === 'wikipedia') {
      const title = url.searchParams.get('titles') ?? '';
      return json(res, 200, { query: { pages: [{ title, extract: `${title} biography` }] } });
    }
    return json(res, 404, {});
  });

  const base = `http://127.0.0.1:${await listen(server)}`;
  return {
    musicbrainzUrl: `${base}/mb`,
    deezerUrl: `${base}/deezer`,
    wikidataUrl: `${base}/wikidata`,
    wikipediaUrl: `${base}/wikipedia`,
    hits,
    down,
    collections,
    series,
    close: () => close(server),
  };
}

/** The items a query like `rgid:(a OR b)` names, or null when it is not one. */
function byIds<T>(query: string, field: string, items: T[], idOf: (item: T) => string): T[] | null {
  const list = query.match(new RegExp(`^${field}:\\(([^)]*)\\)$`))?.[1];
  return list ? items.filter((item) => list.split(' OR ').includes(idOf(item))) : null;
}

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Every word of one is in the other: close to how forgiving the real searches are. */
function alike(name: string, wanted: string[]): boolean {
  const own = words(name);
  return own.length > 0 && wanted.length > 0 && (own.every((w) => wanted.includes(w)) || wanted.every((w) => own.includes(w)));
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}
