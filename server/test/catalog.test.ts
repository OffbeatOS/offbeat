import type { AddResult, AlbumDetail, ArtistDetail, LibraryOptions, LibraryResponse, SearchResponse } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resumesMessage } from '../src/api/catalog.js';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicFiles, requests } from '../src/db/schema.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { type CatalogArtist, type FakeCatalog, WORLD, startFakeCatalog } from './fake-catalog.js';
import { tmpImageDir } from './helpers.js';
import { addToLibrary } from './library-fixture.js';

const BOC = WORLD[0]!;
const [CHILDREN, GEOGADDI] = [BOC.albums[0]!, BOC.albums[1]!];
const fakes: FakeCatalog[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

async function setup(options: Partial<LibraryOptions> = {}, world?: CatalogArtist[]) {
  const fake = await startFakeCatalog(world ? { world } : {});
  fakes.push(fake);
  const db = openDatabase(':memory:');
  const searches: number[][] = [];
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    musicbrainz: { url: fake.musicbrainzUrl, minTimeMs: 0 },
    sources: { deezerUrl: fake.deezerUrl, wikidataUrl: fake.wikidataUrl, wikipediaUrl: fake.wikipediaUrl },
    activity: { autoStart: false },
    discovery: { schedule: null },
    metadata: { autoStart: false },
    searchAlbums: (ids) => searches.push(ids),
  });
  // Covers are warmed in the background; tests never reach for the internet.
  vi.spyOn(app.artwork, 'warmAlbums').mockImplementation(() => undefined);
  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { username: 'admin', password: randomBytes(12).toString('base64url') },
  });
  const cookie = `offbeat_session=${setupRes.cookies.find((c) => c.name === 'offbeat_session')?.value}`;
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), ...options });
  const artistRow = () => db.select().from(musicArtists).where(eq(musicArtists.mbid, BOC.mbid)).get()!;
  const albumId = (mbid: string) => db.select().from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get()!.id;
  const monitored = () => db.select().from(musicAlbums).where(eq(musicAlbums.monitored, true)).all().map((a) => a.title).sort();
  return { app, db, fake, call, searches, artistRow, albumId, monitored };
}

const quiet = { monitorArtists: false, searchOnAdd: false };

/** POSTs an album add (answered at once with 202) and waits for its add-result event. */
async function addAlbum(
  app: Awaited<ReturnType<typeof setup>>['app'],
  call: Awaited<ReturnType<typeof setup>>['call'],
  mbid: string,
  artistMbid: string,
  extra: Record<string, unknown> = {},
): Promise<AddResult> {
  const result = new Promise<AddResult>((resolve) => {
    const off = app.activity.subscribe((event) => {
      if (event.type === 'add-result' && event.data.albumMbid === mbid) {
        off();
        resolve(event.data);
      }
    });
  });
  const res = await call('POST', `/albums/${mbid}`, { artistMbid, ...extra });
  expect(res.statusCode).toBe(202);
  expect(res.json()).toEqual({ status: { kind: 'adding' } });
  return result;
}

describe('search', () => {
  it('ranks an exact artist match first and lists its albums from MusicBrainz', async () => {
    const { call } = await setup();
    const res = (await call('GET', '/search?q=boards%20of%20canada')).json<SearchResponse>();
    expect(res.top).toMatchObject({ kind: 'artist', artist: { name: 'Boards of Canada', inLibrary: false } });
    // Albums only (the EP is on the Artist page), newest first.
    expect(res.albums.map((a) => a.title)).toEqual(['Geogaddi', 'Music Has the Right to Children']);
    expect(res.albums.every((a) => a.status.kind === 'available')).toBe(true);
    expect(res.albums[0]?.coverUrl).toMatch(/^api\/v1\/images\/album\/[0-9a-f-]{36}$/);
  });

  it('puts an album first when the query is an album title', async () => {
    const { call } = await setup();
    const res = (await call('GET', '/search?q=geogaddi')).json<SearchResponse>();
    expect(res.top).toMatchObject({ kind: 'album', album: { title: 'Geogaddi', artistName: 'Boards of Canada' } });
  });

  it('validates the query', async () => {
    const { call } = await setup();
    expect((await call('GET', '/search?q=a')).statusCode).toBe(400);
  });

  it('shows an artist photo and genres, or does without', async () => {
    const { call, fake } = await setup();
    fake.down.deezer = true;
    const without = (await call('GET', '/search?q=bibio')).json<SearchResponse>();
    expect(without.top).toMatchObject({ kind: 'artist', artist: { name: 'Bibio', imageUrl: null } });
    fake.down.deezer = false;
    const withPhoto = (await call('GET', '/search?q=bibio')).json<SearchResponse>();
    expect(withPhoto.top).toMatchObject({ artist: { imageUrl: expect.stringMatching(/^api\/v1\/images\/remote\?u=/) } });
  });

  it('puts the album people mean first when several share a title, even over an artist of that name', async () => {
    const editions = (n: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ mbid: `4444444${n}-000e-4000-8000-0000000000${String(i).padStart(2, '0')}`, date: '1982-11-30' }));
    const world: CatalogArtist[] = [1, 2].map((n) => ({
      mbid: `4444444${n}-0000-4000-8000-000000000000`,
      name: n === 1 ? 'Obscure Band' : 'Famous Singer',
      albums: [{ mbid: `4444444${n}-0000-4000-8000-000000000001`, title: 'Thriller', type: 'Album', date: '1982-11-30', tracks: [], editions: editions(n, n === 1 ? 1 : 20) }],
    }));
    world.push({ mbid: '44444443-0000-4000-8000-000000000000', name: 'Thriller', albums: [] });
    const { call } = await setup({}, world);
    const res = (await call('GET', '/search?q=thriller')).json<SearchResponse>();
    expect(res.top).toMatchObject({ kind: 'album', album: { title: 'Thriller', artistName: 'Famous Singer' } });
    expect(res.albums.map((a) => a.artistName)).toEqual(['Famous Singer', 'Obscure Band']);
    expect(res.artists.map((a) => a.name)).toEqual(['Thriller']);
  });

  it('says so when MusicBrainz cannot be reached', async () => {
    const { call, fake } = await setup();
    fake.down.musicbrainz = true;
    const res = await call('GET', '/search?q=bibio');
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toMatch(/MusicBrainz/);
  });

  it('has a quick answer with the artists, and loads the top one ahead', async () => {
    const { app, call } = await setup();
    const quick = (await call('GET', '/search?q=boards%20of%20canada&quick=true')).json<SearchResponse>();
    expect(quick).toMatchObject({ partial: true, albums: [], top: { kind: 'artist', artist: { mbid: BOC.mbid, name: BOC.name } } });
    const page = (await call('GET', `/artists/${BOC.mbid}?quick=true`)).json<ArtistDetail>();
    expect(page).toMatchObject({ partial: true, name: BOC.name, releases: [] });

    const ahead = vi.spyOn(app.musicbrainz, 'artist');
    const all = (await call('GET', '/search?q=boards%20of%20canada')).json<SearchResponse>();
    expect(all.partial).toBeUndefined();
    expect(all.albums.length).toBeGreaterThan(0);
    expect(ahead).toHaveBeenCalledWith(BOC.mbid);
  });

  it('has a quick answer for an artist no search found', async () => {
    const { call } = await setup();
    const page = (await call('GET', `/artists/${BOC.mbid}?quick=true`)).json<ArtistDetail>();
    expect(page).toMatchObject({ partial: true, name: BOC.name });
    expect((await call('GET', `/artists/${BOC.mbid}`)).json<ArtistDetail>().releases.length).toBeGreaterThan(0);
  });
});

describe('adding an artist', () => {
  it('monitors every album and future releases by default, and searches for them', async () => {
    const { call, db, searches, artistRow, albumId, monitored } = await setup();
    const res = await call('POST', `/artists/${BOC.mbid}`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json<ArtistDetail>()).toMatchObject({ inLibrary: true, monitored: true, overview: 'Boards of Canada biography' });
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: true });
    expect(monitored()).toHaveLength(3);
    expect(searches.map((ids) => ids.sort())).toEqual([BOC.albums.map((a) => albumId(a.mbid)).sort()]);

    // Library has it at once.
    const library = (await call('GET', '/library')).json<LibraryResponse>();
    expect(library.artists.map((a) => a.mbid)).toEqual([BOC.mbid]);
    expect(library.artists[0]!.imageUrl).toMatch(/^api\/v1\/images\/artist\//);
    expect(db.select().from(requests).all()).toMatchObject([{ artistMbid: BOC.mbid, albumMbid: null, requestedBy: 'admin' }]);
  });

  it.each([
    ['latest', ['Geogaddi']],
    ['future', []],
  ] as const)('can monitor only %s albums instead', async (monitorAlbums, expected) => {
    const { call, searches, artistRow, monitored } = await setup({ monitorAlbums });
    await call('POST', `/artists/${BOC.mbid}`, {});
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: true });
    expect(monitored()).toEqual(expected);
    expect(searches).toHaveLength(expected.length);
  });

  it('monitors and searches nothing when Settings says so', async () => {
    const { call, searches, artistRow, monitored } = await setup({ monitorArtists: false });
    expect((await call('POST', `/artists/${BOC.mbid}`, {})).json()).toMatchObject({ inLibrary: true, monitored: false });
    expect(artistRow().monitored).toBe(false);
    expect(monitored()).toEqual([]);
    expect(searches).toEqual([]);
  });

  it('never adds twice, even with overlapping clicks', async () => {
    const { call, db, searches } = await setup();
    const results = await Promise.all([1, 2, 3].map(() => call('POST', `/artists/${BOC.mbid}`, {})));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect((await call('POST', `/artists/${BOC.mbid}`, {})).statusCode).toBe(200);
    expect(db.select().from(musicArtists).all()).toHaveLength(1);
    expect(db.select().from(requests).all()).toHaveLength(1);
    expect(searches).toHaveLength(1);
  });

  it('works without a photo or biography while those services are down', async () => {
    const { call, fake } = await setup();
    fake.down.deezer = true;
    fake.down.wikipedia = true;
    const res = await call('POST', `/artists/${BOC.mbid}`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ inLibrary: true, imageUrl: null, overview: null });
  });
});

describe('adding a single album', () => {
  // Only albums of monitored artists are looked for, so a single-album add must leave
  // the artist monitored, whatever "Monitor new artists" says, with nothing else monitored.
  it.each([true, false])('with Monitor new artists %s, monitors the artist but only this album, with no future releases', async (monitorArtists) => {
    const { app, call, searches, artistRow, albumId, monitored } = await setup({ monitorArtists });
    const result = await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid);
    expect(result).toMatchObject({ ok: true, status: { kind: 'requested' } });
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: false });
    expect(monitored()).toEqual(['Geogaddi']);
    expect(searches).toEqual([[albumId(GEOGADDI.mbid)]]);
    const detail = (await call('GET', `/albums/${GEOGADDI.mbid}`)).json<AlbumDetail>();
    expect(detail).toMatchObject({ title: 'Geogaddi', status: { kind: 'requested' }, artistInLibrary: true });
  });

  it('monitors an artist that was in the library unmonitored, without taking on its future releases', async () => {
    const { app, db, call, searches, artistRow, albumId, monitored } = await setup();
    addToLibrary(db, BOC, { monitored: false, monitorNew: true });
    await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid);
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: false });
    expect(monitored()).toEqual(['Geogaddi']);
    expect(searches).toEqual([[albumId(GEOGADDI.mbid)]]);
  });

  it('asks first when monitoring the artist again would resume other monitored albums', async () => {
    const { app, db, call, artistRow, monitored } = await setup();
    addToLibrary(db, BOC, { monitored: false, monitorAlbums: [CHILDREN.mbid] });

    const refused = await call('POST', `/albums/${GEOGADDI.mbid}`, { artistMbid: BOC.mbid });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe('This will also resume monitoring 1 other album by this artist: Music Has the Right to Children.');
    expect(artistRow().monitored).toBe(false); // nothing changed
    expect(monitored()).toEqual(['Music Has the Right to Children']);

    await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid, { resumeMonitoring: true });
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: false });
    expect(monitored()).toEqual(['Geogaddi', 'Music Has the Right to Children']);
  });

  it('names at most three resumed albums', () => {
    expect(resumesMessage(['A', 'B'])).toBe('This will also resume monitoring 2 other albums by this artist: A and B.');
    expect(resumesMessage(['A', 'B', 'C', 'D', 'E'])).toContain('5 other albums by this artist: A, B, C and 2 more.');
  });

  it('leaves an artist that is already monitored exactly as it was', async () => {
    const { app, db, call, artistRow, monitored } = await setup();
    const { artist } = addToLibrary(db, BOC);
    await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid);
    expect(artistRow()).toEqual(artist);
    expect(monitored()).toEqual(['Geogaddi']);
  });

  it('does not search when searching on add is off, or for an album that is complete', async () => {
    const off = await setup({ searchOnAdd: false });
    await addAlbum(off.app, off.call, GEOGADDI.mbid, BOC.mbid);
    expect(off.searches).toEqual([]);

    const { app, db, call, searches } = await setup();
    addToLibrary(db, BOC, { files: [GEOGADDI.mbid] });
    expect(await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid)).toMatchObject({ ok: true, status: { kind: 'in-library' } });
    expect(searches).toEqual([]);
  });

  it('shows the new status in search results right away', async () => {
    const { app, call } = await setup(quiet);
    await addAlbum(app, call, GEOGADDI.mbid, BOC.mbid);
    const res = (await call('GET', '/search?q=boards%20of%20canada')).json<SearchResponse>();
    expect(res.top).toMatchObject({ kind: 'artist', artist: { inLibrary: true } });
    const statuses = Object.fromEntries(res.albums.map((a) => [a.title, a.status.kind]));
    expect(statuses).toEqual({ Geogaddi: 'requested', 'Music Has the Right to Children': 'available' });
  });
});

describe('artist and album pages', () => {
  it('works by MBID before and after adding', async () => {
    const { call } = await setup(quiet);
    const before = (await call('GET', `/artists/${BOC.mbid}`)).json<ArtistDetail>();
    expect(before).toMatchObject({ name: 'Boards of Canada', inLibrary: false, monitored: null, overview: 'Boards of Canada biography' });
    const source = { name: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Boards_of_Canada', licence: 'CC BY-SA 4.0' };
    expect(before.overviewSource).toMatchObject(source);
    expect(before.releases.map((r) => r.title)).toEqual(['Geogaddi', 'In a Beautiful Place Out in the Country', 'Music Has the Right to Children']);

    await call('POST', `/artists/${BOC.mbid}`, {});
    const after = (await call('GET', `/artists/${BOC.mbid}`)).json<ArtistDetail>();
    expect(after).toMatchObject({ inLibrary: true, monitored: false, overviewSource: source });
    expect(after.releases).toEqual(before.releases);
  });

  it('toggles monitoring for library artists only, including what they release next', async () => {
    const { call, db, artistRow } = await setup();
    expect((await call('PATCH', `/artists/${BOC.mbid}`, { monitored: true })).statusCode).toBe(404);
    addToLibrary(db, BOC, { monitored: false, monitorNew: false });
    expect((await call('PATCH', `/artists/${BOC.mbid}`, { monitored: true })).json()).toMatchObject({ monitored: true });
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: true });
  });

  it('gives each track on disk its file and media type, for streaming', async () => {
    const { db, call } = await setup();
    const { albums } = addToLibrary(db, BOC, { files: [GEOGADDI.mbid] });
    const files = albums[1]!.files;
    db.delete(musicFiles).where(eq(musicFiles.id, files[2]!.id)).run();
    const detail = (await call('GET', `/albums/${GEOGADDI.mbid}`)).json<AlbumDetail>();
    expect(detail).toMatchObject({ status: { kind: 'partial', missingTracks: 1 }, trackFileCount: 2, trackCount: 3 });
    expect(detail.tracks.map((t) => [t.position, t.title, t.durationMs, t.trackFileId, t.mimeType])).toEqual([
      ['1', 'Music Is Math', 321000, files[0]!.id, 'audio/flac'],
      ['2', '1969', 260000, files[1]!.id, 'audio/flac'],
      ['3', 'Julie and Candy', 330000, null, null],
    ]);
  });

  it('loads the track list the first time a library album is opened, and does without while MusicBrainz is down', async () => {
    const { db, call, fake } = await setup();
    addToLibrary(db, BOC, { tracks: false });
    fake.down.musicbrainz = true;
    const without = await call('GET', `/albums/${GEOGADDI.mbid}`);
    expect(without.statusCode).toBe(200);
    expect(without.json()).toMatchObject({ title: 'Geogaddi', tracks: [], trackCount: 0 });
    fake.down.musicbrainz = false;
    expect((await call('GET', `/albums/${GEOGADDI.mbid}`)).json<AlbumDetail>().tracks).toHaveLength(3);
  });

  it('shows an album page from MusicBrainz for artists not in the library', async () => {
    const { call } = await setup();
    const res = (await call('GET', `/albums/${CHILDREN.mbid}`)).json<AlbumDetail>();
    expect(res).toMatchObject({
      title: 'Music Has the Right to Children',
      artistName: 'Boards of Canada',
      artistInLibrary: false,
      monitored: null,
      trackFileCount: null,
      trackCount: null,
    });
    expect(res.tracks[0]).toEqual({ position: '1', title: 'Wildlife Analysis', durationMs: 77000, hasFile: null, trackFileId: null, mimeType: null });
    expect(res.more.map((r) => r.title)).toEqual(['Geogaddi', 'In a Beautiful Place Out in the Country']);
  });

  it.each(['not-an-id', '12345', '69158f97-4c07-4c4e-baf8'])('rejects MBID %j', async (id) => {
    const { call } = await setup();
    expect((await call('GET', `/artists/${id}`)).statusCode).toBe(400);
  });

  it('404s an unknown artist', async () => {
    const { call } = await setup();
    expect((await call('GET', '/artists/00000000-0000-4000-8000-000000000999')).statusCode).toBe(404);
  });
});

describe('album page actions', () => {
  it('reports monitoring and track counts, with more releases by the artist', async () => {
    const { db, call } = await setup();
    addToLibrary(db, BOC, { monitorAlbums: [GEOGADDI.mbid] });
    const album = (await call('GET', `/albums/${GEOGADDI.mbid}`)).json<AlbumDetail>();
    expect(album).toMatchObject({ monitored: true, trackFileCount: 0, trackCount: 3, status: { kind: 'requested' } });
    expect(album.more.map((r) => r.title)).toEqual(['In a Beautiful Place Out in the Country', 'Music Has the Right to Children']);
  });

  it('toggles album monitoring and searches, only for albums in the library', async () => {
    const { db, call, searches, albumId } = await setup();
    expect((await call('PATCH', `/albums/${GEOGADDI.mbid}`, { monitored: true })).statusCode).toBe(404);
    expect((await call('POST', `/albums/${GEOGADDI.mbid}/search`, {})).statusCode).toBe(404);

    addToLibrary(db, BOC, { monitorAlbums: [GEOGADDI.mbid] });
    const off = (await call('PATCH', `/albums/${GEOGADDI.mbid}`, { monitored: false })).json<AlbumDetail>();
    expect(off).toMatchObject({ monitored: false, status: { kind: 'available' } });
    expect((await call('POST', `/albums/${GEOGADDI.mbid}/search`, {})).statusCode).toBe(202);
    expect(searches).toEqual([[albumId(GEOGADDI.mbid)]]);
  });

  it('monitors the artist along with an album, unless other albums would come along', async () => {
    const { db, call, artistRow } = await setup();
    addToLibrary(db, BOC, { monitored: false });
    await call('PATCH', `/albums/${GEOGADDI.mbid}`, { monitored: true });
    expect(artistRow()).toMatchObject({ monitored: true, monitorNew: false });

    db.update(musicArtists).set({ monitored: false }).run();
    await call('PATCH', `/albums/${CHILDREN.mbid}`, { monitored: true });
    expect(artistRow().monitored).toBe(false);
  });
});
