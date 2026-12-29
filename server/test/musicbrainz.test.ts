import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { musicbrainzCache } from '../src/db/schema.js';
import type { DeezerClient } from '../src/integrations/deezer/client.js';
import { MusicBrainzClient, MusicBrainzNotFound } from '../src/integrations/musicbrainz/client.js';
import { type MbEdition, pickEdition } from '../src/integrations/musicbrainz/editions.js';
import { WikipediaClient } from '../src/integrations/wikipedia/client.js';
import { ArtistInfo } from '../src/library/artist-info.js';

const silentLog = { debug() {}, info() {}, warn() {} } as unknown as FastifyBaseLogger;
const MBID = '69158f97-4c07-4c4e-baf8-4e4ab1ed666e';
const artist = (name: string) => ({ id: MBID, name });
afterEach(() => vi.unstubAllGlobals());

/** Answers requests with `answer`, and returns the paths asked for. */
function stub(answer: (path: string, call: number) => Response | Promise<Response>) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = decodeURIComponent(String(url).replace('http://mb/', ''));
    asked.push(path);
    return answer(path, asked.length);
  });
  return asked;
}

const client = (db = openDatabase(':memory:'), minTime = 0) => new MusicBrainzClient(db, silentLog, 'http://mb', minTime);

describe('MusicBrainz client', () => {
  it('answers someone waiting before background work that queued earlier', async () => {
    // The first request is held until all the others are in line.
    const asked = stub(async (_path, call) => {
      if (call === 1) await new Promise((resolve) => setTimeout(resolve, 400));
      return Response.json(artist('x'));
    });
    const musicbrainz = client();
    const later = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => musicbrainz.background.artist(id));
    const now = musicbrainz.artist('now');
    await Promise.all([...later, now]);
    const order = asked.map((p) => p.match(/^artist\/(\w+)/)![1]);
    // The one under way and the one already given the next slot still go first.
    expect(order.indexOf('now')).toBeLessThanOrEqual(2);
    expect(order).toHaveLength(7);
  });

  it('does not ask what nobody waits for any more, unless somebody else does', async () => {
    let answer: (() => void) | undefined;
    const asked = stub(async (_path, call) => {
      if (call === 1) await new Promise<void>((resolve) => (answer = resolve));
      return Response.json(artist('x'));
    });
    const musicbrainz = client();
    const gone = new AbortController();
    const first = musicbrainz.artist('first');
    const left = musicbrainz.until(gone.signal).artist('left');
    const shared = [musicbrainz.until(gone.signal).artist('shared'), musicbrainz.artist('shared')];
    const last = musicbrainz.background.artist('last');
    const failed = expect(left).rejects.toThrow('Nobody is waiting');
    await vi.waitFor(() => expect(answer).toBeDefined());
    gone.abort();
    answer!();
    await Promise.all([first, failed, last, ...shared]);
    expect(asked.map((p) => p.match(/^artist\/(\w+)/)![1])).toEqual(['first', 'shared', 'last']);
    // Somebody who asks after that gets an answer.
    await musicbrainz.artist('left');
    expect(asked).toHaveLength(4);
  });

  it('keeps asking a busy MusicBrainz while somebody waits', async () => {
    const busy = stub((_path, call) => (call < 6 ? new Response(null, { status: 503 }) : Response.json(artist('Found'))));
    expect((await client().artist(MBID)).name).toBe('Found');
    expect(busy).toHaveLength(6);
    const later = stub(() => new Response(null, { status: 503 }));
    await expect(client().background.artist(MBID)).rejects.toThrow('busy');
    expect(later).toHaveLength(3);
  });

  it('asks again when MusicBrainz is busy, but not for what does not exist', async () => {
    const busy = stub((_path, call) => (call < 3 ? new Response(null, { status: 503 }) : Response.json(artist('Found'))));
    expect((await client().artist(MBID)).name).toBe('Found');
    expect(busy).toHaveLength(3);
    const missing = stub(() => new Response(null, { status: 404 }));
    await expect(client().artist(MBID)).rejects.toBeInstanceOf(MusicBrainzNotFound);
    expect(missing).toHaveLength(1);
    // Tags can hold something that is not an MBID at all.
    stub(() => new Response(null, { status: 400 }));
    await expect(client().releaseGroup('nonsense')).rejects.toBeInstanceOf(MusicBrainzNotFound);
  });

  it('reads on when MusicBrainz cuts a page of releases with tracks short', async () => {
    const releases = ['a', 'b', 'c'].map((id) => ({ id, status: 'Official', media: [{ position: 1, tracks: [{ position: 1, title: id }] }] }));
    const asked = stub((path) => {
      const offset = Number(path.match(/offset=(\d+)/)![1]);
      return Response.json({ 'release-count': 3, releases: releases.slice(offset, offset + 2) });
    });
    expect((await client().editionsWithTracks('g')).map((e) => e.mbid)).toEqual(['a', 'b', 'c']);
    expect(asked).toHaveLength(2);
  });

  it('gives somebody who waits the saved answer at once, and fetches a new one meanwhile', async () => {
    const db = openDatabase(':memory:');
    const musicbrainz = client(db);
    stub(() => Response.json(artist('Old')));
    await musicbrainz.artist(MBID);
    db.update(musicbrainzCache).set({ fetchedAt: new Date(0) }).run();
    let answer: (() => void) | undefined;
    vi.stubGlobal('fetch', () => new Promise((resolve) => (answer = () => resolve(Response.json(artist('New'))))));
    expect((await musicbrainz.artist(MBID)).name).toBe('Old');
    // Work nobody waits for wants what is true now.
    const background = musicbrainz.background.artist(MBID);
    await vi.waitFor(() => expect(answer).toBeDefined());
    answer!();
    expect((await background).name).toBe('New');
    expect((await musicbrainz.artist(MBID)).name).toBe('New');
    // Gone there: the next one to look hears it.
    db.update(musicbrainzCache).set({ fetchedAt: new Date(0) }).run();
    stub(() => new Response(null, { status: 404 }));
    expect((await musicbrainz.artist(MBID)).name).toBe('New');
    await vi.waitFor(() => expect(musicbrainz.artist(MBID)).rejects.toBeInstanceOf(MusicBrainzNotFound));
  });

  it('shares overlapping requests, caches, and serves an old copy when MusicBrainz fails', async () => {
    const db = openDatabase(':memory:');
    const musicbrainz = client(db);
    const asked = stub(() => Response.json(artist('Cached')));
    await Promise.all([musicbrainz.artist(MBID), musicbrainz.background.artist(MBID)]);
    await musicbrainz.artist(MBID);
    expect(asked).toHaveLength(1);

    db.update(musicbrainzCache).set({ fetchedAt: new Date(0) }).run();
    const failing = stub(() => new Response(null, { status: 503 }));
    expect((await musicbrainz.background.artist(MBID)).name).toBe('Cached');
    expect(failing).toHaveLength(1); // no point in waiting for retries
    // Gone is an answer, not a failure.
    stub(() => new Response(null, { status: 404 }));
    await expect(musicbrainz.background.artist(MBID)).rejects.toBeInstanceOf(MusicBrainzNotFound);
  });

  it('escapes what was typed', async () => {
    const asked = stub(() => Response.json({ artists: [] }));
    await client().searchArtists('AC/DC OR (what?)');
    expect(asked[0]).toContain('query=(ac\\/dc or \\(what\\?\\))');
  });

  it('looks up many artists a batch at a time, and ignores what is not an id', async () => {
    const asked = stub(() => Response.json({ artists: [] }));
    const ids = Array.from({ length: 41 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await client().artistsById([...ids, 'x) OR *:*']);
    expect(asked).toHaveLength(2);
    expect(asked.join()).not.toContain('*:*');
  });

  it('leaves out videos, and numbers tracks by disc only when there are several', async () => {
    const recording = (id: string, video = false) => ({ id, length: 1000, video });
    stub((path) =>
      path.startsWith('release-group/')
        ? Response.json({ id: 'g', title: 'G', releases: [{ id: 'r', status: 'Official', date: '2000', media: [{ format: 'CD', 'track-count': 2 }, { format: 'DVD-Video', 'track-count': 1 }] }] })
        : Response.json({
            id: 'r',
            'release-group': { id: 'g' },
            media: [
              { position: 1, format: 'CD', tracks: [{ position: 1, number: 'A1', title: 'Song', recording: recording('1') }, { position: 2, number: '2', title: 'Clip', recording: recording('2', true) }] },
              { position: 2, format: 'DVD-Video', tracks: [{ position: 1, number: '1', title: 'Film', recording: recording('3') }] },
            ],
          }),
    );
    expect(await client().tracks('g')).toEqual([{ position: 'A1', title: 'Song', durationMs: 1000 }]);
  });
});

describe('pickEdition', () => {
  const edition = (id: string, date: string | null, tracks: number, extra: Partial<MbEdition> = {}): MbEdition => ({
    id,
    date,
    status: 'Official',
    media: [{ format: 'CD', trackCount: tracks }],
    ...extra,
  });

  it('takes the earliest official CD or digital edition with the usual number of tracks', () => {
    const editions = [
      edition('promo', '1990', 10, { status: 'Promotion' }),
      edition('vinyl', '1991', 10, { media: [{ format: '12" Vinyl', trackCount: 10 }] }),
      edition('japan', '1991-02', 12),
      edition('digital', '2010', 10, { media: [{ format: 'Digital Media', trackCount: 10 }] }),
      edition('cd', '1991-03', 10),
      edition('undated', null, 10),
      edition('empty', '1980', 0),
    ];
    expect(pickEdition(editions)?.id).toBe('cd');
    expect(pickEdition([...editions].reverse())?.id).toBe('cd');
  });

  it('settles for what there is', () => {
    expect(pickEdition([edition('bootleg', '1990', 5, { status: 'Bootleg' })])?.id).toBe('bootleg');
    expect(pickEdition([edition('tape', '1990', 5, { media: [{ format: 'Cassette', trackCount: 5 }] })])?.id).toBe('tape');
    expect(pickEdition([edition('empty', '1990', 0)])).toBeNull();
    expect(pickEdition([])).toBeNull();
  });
});

describe('artist photos and biographies', () => {
  const picture = (id: number) => `https://cdn-images.dzcdn.net/images/artist/${id}/500x500.jpg`;
  const noWikipedia = {} as WikipediaClient;

  it('takes the namesake that made one of the albums, or else the best known', async () => {
    const deezer = {
      searchArtists: async () => [
        { id: 1, name: 'Nirvana', nb_fan: 9_000_000, picture_big: picture(1) },
        { id: 2, name: 'NIRVANA', nb_fan: 300, picture_big: picture(2) },
        { id: 3, name: 'Nirvana Tribute', nb_fan: 99_000_000, picture_big: picture(3) },
      ],
      albums: async (id: number) => [{ id, title: id === 2 ? 'All of Us' : 'Nevermind' }],
    } as unknown as DeezerClient;
    const info = new ArtistInfo(openDatabase(':memory:'), deezer, noWikipedia, silentLog);
    expect((await info.photo('a', 'Nirvana'))?.imageUrl).toBe(picture(1));
    expect((await info.photo('b', 'Nirvana', ['All of Us']))?.imageUrl).toBe(picture(2));
    expect((await info.photo('b', 'Nirvana'))?.imageUrl).toBe(picture(2)); // known by now
    expect(await info.photo('c', 'Nirvana UK')).toBeNull();
  });

  it('ignores the gray stand-in picture, and never throws', async () => {
    const deezer = { searchArtists: vi.fn(async () => [{ id: 1, name: 'X', picture_big: 'https://cdn-images.dzcdn.net/images/artist//500x500.jpg' }]) };
    const info = new ArtistInfo(openDatabase(':memory:'), deezer as unknown as DeezerClient, noWikipedia, silentLog);
    expect(await info.photo('a', 'X')).toBeNull();
    deezer.searchArtists.mockRejectedValue(new Error('down'));
    expect(await info.photo('b', 'X')).toBeNull();
    expect(await info.biography('b', [])).toBeNull();
  });

  it('reads the linked article, through Wikidata when needed, but not a list of namesakes', async () => {
    const asked: URL[] = [];
    let page: object = { title: 'The Band (group)', extract: 'A band.\n' };
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(new URL(url));
      return Response.json(String(url).startsWith('http://wd') ? { entities: { Q9: { sitelinks: { enwiki: { title: 'The Band (group)' } } } } } : { query: { pages: [page] } });
    });
    const wikipedia = new WikipediaClient('http://wp/api', 'http://wd/api');
    expect(await wikipedia.biography([{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9' }])).toEqual({
      text: 'A band.',
      url: 'https://en.wikipedia.org/wiki/The_Band_(group)',
    });
    expect(asked.map((u) => u.searchParams.get('ids') ?? u.searchParams.get('titles'))).toEqual(['Q9', 'The Band (group)']);
    await wikipedia.biography([{ type: 'wikipedia', url: 'https://en.wikipedia.org/wiki/Beyonc%C3%A9_(singer)' }]);
    expect(asked[2]!.searchParams.get('titles')).toBe('Beyoncé (singer)');
    page = { extract: 'The Band may refer to:', pageprops: { disambiguation: '' } };
    expect(await wikipedia.biography([{ type: 'wikipedia', url: 'https://en.wikipedia.org/wiki/The_Band' }])).toBeNull();
    expect(await wikipedia.biography([])).toBeNull();
  });
});
