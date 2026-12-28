import type { ListExclusionsView, ListPreview, ListRequest, ListSource, ListsView } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { type RequestListener, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { blocklist, jobs, musicAlbums, musicArtists, users } from '../src/db/schema.js';
import { checkAddress, fetchList } from '../src/lists/address.js';
import { parsePlain } from '../src/lists/plain.js';
import { type CatalogArtist, startFakeCatalog } from './fake-catalog.js';
import { LASTFM_KEY, startFakeListening } from './fake-listening.js';
import { tmpImageDir } from './helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const id = (artist: number, album = 0) => `aaaaaaaa-0000-4000-8000-${String(artist * 100 + album).padStart(12, '0')}`;
const artist = (n: number, name: string, albums = 2): CatalogArtist => ({
  mbid: id(n),
  name,
  albums: Array.from({ length: albums }, (_, i) => ({
    mbid: id(n, i + 1),
    title: `${name.split(' ')[0]} ${['First', 'Second', 'Third'][i]}`,
    type: 'Album',
    date: `200${i}-01-01`,
    tracks: [{ title: 'One', durationMs: 200_000, recordingMbid: id(n, i + 50) }],
  })),
});
const [ALPHA, BETA, GAMMA, DELTA] = [artist(1, 'Alpha'), artist(2, 'Beta'), artist(3, 'Gamma'), artist(4, 'Delta')];
/** Two bands of one name. */
const [TWIN, OTHER_TWIN] = [artist(5, 'Twin'), artist(6, 'Twin')];

async function setup() {
  const catalog = await startFakeCatalog({ world: [ALPHA!, BETA!, GAMMA!, DELTA!, TWIN!, OTHER_TWIN!] });
  const listening = await startFakeListening();
  const searched: number[] = [];
  const db = openDatabase(':memory:');
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    musicbrainz: { url: catalog.musicbrainzUrl, minTimeMs: 0 },
    sources: {
      lastfmUrl: listening.lastfmUrl,
      listenbrainzUrl: listening.listenbrainzUrl,
      deezerUrl: catalog.deezerUrl,
      wikidataUrl: catalog.wikidataUrl,
      wikipediaUrl: catalog.wikipediaUrl,
    },
    activity: { autoStart: false },
    discovery: { schedule: null },
    metadata: { autoStart: false },
    lists: { tickMs: null },
    searchAlbums: (ids) => searched.push(...ids),
  });
  cleanup.push(() => catalog.close(), () => listening.close(), () => app.close());
  const res = await app.inject({ method: 'POST', url: '/api/v1/setup/admin', payload: { username: 'sam', password: randomBytes(12).toString('base64url') } });
  const cookie = `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')!.value}`;
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload: object = {}) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(method === 'GET' ? {} : { payload }) });
  const lists = async () => (await call('GET', '/settings/lists')).json<ListsView>();
  const request = (source: ListSource, over: Partial<ListRequest> = {}): ListRequest => ({
    name: 'Mine', enabled: true, mode: 'monitor', monitorAlbums: 'latest', profileId: null, rootFolderId: null, search: true, maxPerRun: 5, every: 'day', source, ...over,
  });
  /** Adds a list and waits for its first check. */
  const add = async (source: ListSource, over: Partial<ListRequest> = {}) => {
    const made = await call('POST', '/settings/lists', request(source, over));
    expect([made.statusCode, made.body]).toEqual([201, expect.anything()]);
    await app.lists.idle();
    return (await lists()).lists.at(-1)!;
  };
  const check = async (list: string) => {
    expect((await call('POST', `/settings/lists/${list}/check`)).statusCode).toBe(202);
    await app.lists.idle();
    return (await lists()).lists.find((l) => l.id === list)!;
  };
  const library = () => db.select().from(musicArtists).all().map((a) => a.name).sort();
  const monitored = () => db.select().from(musicAlbums).where(eq(musicAlbums.monitored, true)).all().map((a) => a.title).sort();
  const connectLastfm = () => call('PUT', '/settings/lastfm', { apiKey: LASTFM_KEY });
  return { app, db, call, lists, request, add, check, library, monitored, searched, catalog, listening, connectLastfm };
}

const text = (...lines: string[]): ListSource => ({ kind: 'text', text: lines.join('\n'), items: 'artists' });
const albums = (...lines: string[]): ListSource => ({ kind: 'text', text: lines.join('\n'), items: 'albums' });

describe('checking a list', () => {
  it('adds a few at a time, with its own choices, and remembers what it did', async () => {
    const { add, check, library, monitored, searched, lists, db } = await setup();
    const list = await add(text('Alpha', 'Beta', 'Gamma'), { maxPerRun: 2 });
    expect(library()).toEqual(['Alpha', 'Beta']);
    expect(monitored()).toEqual(['Alpha Second', 'Beta Second']);
    expect(searched).toHaveLength(2);
    expect(list).toMatchObject({ state: 'idle', left: 1, error: null, notFound: [], suggestions: [] });
    expect((await lists()).history.map((h) => [h.name, h.list])).toEqual([['Beta', 'Mine'], ['Alpha', 'Mine']]);
    expect(await check(list.id)).toMatchObject({ left: 0 });
    expect(library()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(db.select().from(jobs).where(eq(jobs.name, 'lists')).get()).toMatchObject({ error: null });
  });

  it('adds without monitoring or searching when told to', async () => {
    const { add, library, monitored, searched } = await setup();
    await add(text('Alpha'), { mode: 'add' });
    expect(library()).toEqual(['Alpha']);
    expect(monitored()).toEqual([]);
    expect(searched).toEqual([]);
  });

  it('only suggests when told to, and people decide', async () => {
    const { add, call, check, library, monitored } = await setup();
    const list = await add(text('Alpha', 'Beta'), { mode: 'suggest' });
    expect(library()).toEqual([]);
    expect(list.suggestions.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
    const accepted = await call('POST', `/settings/lists/${list.id}/suggestions`, { mbid: ALPHA!.mbid, action: 'add' });
    expect(accepted.json<ListsView>().lists[0]!.suggestions.map((s) => s.name)).toEqual(['Beta']);
    expect(library()).toEqual(['Alpha']);
    expect(monitored()).toEqual(['Alpha Second']);
    await call('POST', `/settings/lists/${list.id}/suggestions`, { mbid: BETA!.mbid, action: 'exclude' });
    expect((await check(list.id)).suggestions).toEqual([]);
    expect((await call('POST', `/settings/lists/${list.id}/suggestions`, { mbid: BETA!.mbid, action: 'add' })).statusCode).toBe(404);
  });

  it('never brings back what someone removed, excluded, or blocked in Discover', async () => {
    const { add, call, check, db, library } = await setup();
    db.insert(blocklist).values({ userId: db.select().from(users).get()!.id, kind: 'artist', key: GAMMA!.mbid, name: 'Gamma', source: 'discover' }).run();
    await call('POST', '/settings/lists/exclusions', { kind: 'artist', mbid: BETA!.mbid, name: 'Beta', artistName: null });
    const list = await add(text('Alpha', 'Beta', 'Gamma', 'Delta'));
    expect(library()).toEqual(['Alpha', 'Delta']);
    expect((await call('POST', `/manage/artists/${ALPHA!.mbid}/remove`, { withFiles: true })).statusCode).toBe(200);
    await check(list.id);
    expect(library()).toEqual(['Delta']);
    const { exclusions, blockedInDiscover } = (await call('GET', '/settings/lists/exclusions')).json<ListExclusionsView>();
    expect(exclusions.map((e) => [e.name, e.reason])).toEqual([['Alpha', 'removed'], ['Beta', 'excluded']]);
    expect(blockedInDiscover).toBe(1);
    // Until someone says that it may.
    await call('DELETE', `/settings/lists/exclusions/${ALPHA!.mbid}`);
    await check(list.id);
    expect(library()).toEqual(['Alpha', 'Delta']);
  });

  it('keeps an artist that leaves the list', async () => {
    const { add, call, request, app, library } = await setup();
    const list = await add(text('Alpha'));
    expect((await call('PUT', `/settings/lists/${list.id}`, request(text('Beta')))).statusCode).toBe(200);
    await app.lists.idle();
    expect(library()).toEqual(['Alpha', 'Beta']);
    expect((await call('DELETE', `/settings/lists/${list.id}`)).json<ListsView>().lists).toEqual([]);
    expect(library()).toEqual(['Alpha', 'Beta']);
  });

  it('adds single albums, and leaves one alone that somebody turned off again', async () => {
    const { add, check, db, monitored, library } = await setup();
    const list = await add(albums('Alpha - Alpha First'));
    expect(library()).toEqual(['Alpha']);
    expect(monitored()).toEqual(['Alpha First']);
    db.update(musicAlbums).set({ monitored: false }).run();
    await check(list.id);
    expect(monitored()).toEqual([]);
  });

  it('asks before going on with an artist somebody stopped monitoring', async () => {
    const { add, call, db, monitored } = await setup();
    await add(text('Alpha'), { monitorAlbums: 'latest' });
    db.update(musicArtists).set({ monitored: false }).run();
    const list = await add(albums('Alpha - Alpha First'), { name: 'Albums' });
    expect(monitored()).toEqual(['Alpha Second']);
    expect(list.suggestions).toMatchObject([{ name: 'Alpha First', note: 'You stopped monitoring Alpha. Adding this also looks for 1 other album again.' }]);
    await call('POST', `/settings/lists/${list.id}/suggestions`, { mbid: id(1, 1), action: 'add' });
    expect(monitored()).toEqual(['Alpha First', 'Alpha Second']);
    expect(db.select().from(musicArtists).get()!.monitored).toBe(true);
  });

  it('says what it could not match for certain, and takes the answer', async () => {
    const { add, call, check, library } = await setup();
    const list = await add(text('Twin', 'Nobody At All', 'Alpha'));
    expect(library()).toEqual(['Alpha']);
    expect(list.notFound.map((n) => n.name)).toEqual(['Twin', 'Nobody At All']);
    const [twin, nobody] = list.notFound;
    expect((await call('POST', `/settings/lists/${list.id}/not-found`, { key: twin!.key, mbid: id(99) })).statusCode).toBe(422);
    const answered = await call('POST', `/settings/lists/${list.id}/not-found`, { key: twin!.key, mbid: OTHER_TWIN!.mbid });
    expect(answered.json<ListsView>().lists[0]!.notFound.map((n) => n.name)).toEqual(['Nobody At All']);
    expect(library()).toEqual(['Alpha', 'Twin']);
    await call('POST', `/settings/lists/${list.id}/not-found`, { key: nobody!.key, mbid: null });
    expect(await check(list.id)).toMatchObject({ notFound: [], leftOut: 1 });
    await call('DELETE', `/settings/lists/${list.id}/not-found`);
    expect((await check(list.id)).notFound).toHaveLength(1);
  });

  it('picks the well known one of several artists with a name', async () => {
    const { add, db, listening } = await setup();
    listening.popularity.set(TWIN!.mbid, 3).set(OTHER_TWIN!.mbid, 5000);
    await add(text('Twin'));
    expect(db.select().from(musicArtists).all().map((a) => a.mbid)).toEqual([OTHER_TWIN!.mbid]);
  });

  it('stops while MusicBrainz is down, says so, and tries again before the next day', async () => {
    const { app, add, catalog, library, db } = await setup();
    catalog.down.musicbrainz = true;
    const list = await add(text('Alpha'));
    expect(list.error).toContain('MusicBrainz');
    expect(list.notFound).toEqual([]);
    expect(Date.parse(list.nextRunAt!) - Date.now()).toBeLessThan(61 * 60_000);
    expect(db.select().from(jobs).where(eq(jobs.name, 'lists')).get()!.error).toContain('Settings, Lists');
    catalog.down.musicbrainz = false;
    app.lists.tick();
    await app.lists.idle();
    expect(library()).toEqual([]);
    app.lists.tick(Date.now() + 61 * 60_000);
    await app.lists.idle();
    expect(library()).toEqual(['Alpha']);
  });

  it('does nothing while it is off, and checks once it is turned on', async () => {
    const { app, add, call, request, library } = await setup();
    const list = await add(text('Alpha'), { enabled: false });
    app.lists.tick();
    await app.lists.idle();
    expect(list.nextRunAt).toBeNull();
    expect((await call('POST', `/settings/lists/${list.id}/check`)).statusCode).toBe(409);
    expect(library()).toEqual([]);
    await call('PUT', `/settings/lists/${list.id}`, request(text('Alpha')));
    await app.lists.idle();
    expect(library()).toEqual(['Alpha']);
  });

  it('notes new albums that an update from MusicBrainz brought', async () => {
    const { app, add, db, lists } = await setup();
    await add(text('Alpha'));
    app.metadata.onNewAlbums!([db.select().from(musicAlbums).all()[0]!.id]);
    expect((await lists()).history[0]).toMatchObject({ kind: 'album', artistName: 'Alpha', list: null });
  });
});

describe('preview', () => {
  it('says what a list would add, and adds nothing', async () => {
    const { add, call, library } = await setup();
    await add(text('Alpha'));
    await call('POST', '/settings/lists/exclusions', { kind: 'artist', mbid: BETA!.mbid, name: 'Beta', artistName: null });
    const res = await call('POST', '/settings/lists/preview', { source: text('Alpha', 'Beta', 'Twin', 'Gamma', 'Delta'), maxPerRun: 1 });
    const { total, items } = res.json<ListPreview>();
    expect(total).toBe(5);
    expect(items.map((i) => [i.name, i.state, i.first])).toEqual([
      ['Alpha', 'in-library', false],
      ['Beta', 'excluded', false],
      ['Twin', 'not-found', false],
      ['Gamma', 'new', true],
      ['Delta', 'new', false],
    ]);
    expect(library()).toEqual(['Alpha']);
  });

  it('refuses what is not a source', async () => {
    const { call } = await setup();
    const preview = (source: object) => call('POST', '/settings/lists/preview', { source, maxPerRun: 1 });
    expect((await preview({ kind: 'spotify' })).statusCode).toBe(400);
    expect((await preview({ kind: 'musicbrainz-series', series: 'not an id' })).json().message).toContain('enter the address of the series');
    expect((await preview({ kind: 'lastfm-chart' })).json()).toMatchObject({ message: 'Connect Last.fm in Settings, Integrations first' });
  });
});

describe('sources', () => {
  it('reads Last.fm', async () => {
    const { add, call, connectLastfm, listening, library, monitored, db } = await setup();
    await connectLastfm();
    listening.lastfmLists.set('user.gettopartists', { topartists: { artist: { name: 'Alpha', mbid: '', playcount: '3' } } });
    listening.lastfmLists.set('user.gettopalbums', { topalbums: { album: [{ name: 'Beta First', mbid: 'x', playcount: '3', artist: { name: 'Beta', mbid: '' } }] } });
    listening.lastfmLists.set('user.getlovedtracks', { lovedtracks: { track: [{ name: 'One', artist: { name: 'Gamma', mbid: '' } }, { name: 'Two', artist: { name: 'Gamma', mbid: '' } }] } });
    listening.lastfmLists.set('tag.gettopartists', { topartists: { artist: [{ name: 'Delta', mbid: DELTA!.mbid }] } });
    listening.lastfmLists.set('chart.gettopartists', { artists: { artist: [{ name: 'Twin', mbid: OTHER_TWIN!.mbid, playcount: '1' }] } });
    // Last.fm's id only counts together with being the better known one.
    listening.popularity.set(TWIN!.mbid, 10).set(OTHER_TWIN!.mbid, 20);
    await add({ kind: 'lastfm-user', username: 'sam', items: 'artists', period: 'month' }, { name: 'a' });
    await add({ kind: 'lastfm-user', username: 'sam', items: 'albums', period: 'all' }, { name: 'b' });
    await add({ kind: 'lastfm-user', username: 'sam', items: 'loved', period: 'all' }, { name: 'c' });
    await add({ kind: 'lastfm-tag', tag: 'Punk', items: 'artists' }, { name: 'd' });
    await add({ kind: 'lastfm-chart' }, { name: 'e' });
    expect(library()).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma', 'Twin']);
    expect(db.select().from(musicArtists).all().map((a) => a.mbid)).toContain(OTHER_TWIN!.mbid);
    expect(monitored()).toContain('Beta First');
    expect(monitored()).not.toContain('Beta Second');
    expect(listening.requests.some((r) => r.includes('period=1month'))).toBe(true);
    const unknown = await call('POST', '/settings/lists/preview', { source: { kind: 'lastfm-user', username: 'nobody', items: 'albums', period: 'all' }, maxPerRun: 1 });
    expect([unknown.statusCode, unknown.json().message]).toEqual([422, 'Last.fm has no user with that name']);
  });

  it('reads ListenBrainz', async () => {
    const { add, call, catalog, listening, library, monitored } = await setup();
    const playlist = 'bbbbbbbb-0000-4000-8000-000000000001';
    listening.listenbrainzLists.set('stats/user/sam_lb/artists', { payload: { artists: [{ artist_mbid: ALPHA!.mbid, artist_name: 'Alpha', listen_count: 3 }] } });
    listening.listenbrainzLists.set('stats/user/sam_lb/release-groups', {
      payload: { release_groups: [{ release_group_mbid: id(2, 1), release_group_name: 'Beta First', artist_name: 'Beta', artist_mbids: [BETA!.mbid], listen_count: 3 }] },
    });
    listening.listenbrainzLists.set(`playlist/${playlist}`, {
      playlist: {
        track: [
          {
            title: 'One',
            creator: 'Gamma',
            album: 'Gamma First',
            extension: { 'https://musicbrainz.org/doc/jspf#track': { additional_metadata: { artists: [{ artist_mbid: GAMMA!.mbid, artist_credit_name: 'Gamma' }] } } },
          },
        ],
      },
    });
    await add({ kind: 'listenbrainz-user', username: 'sam_lb', items: 'artists', period: 'year' }, { name: 'a' });
    // The ids come with it, so nothing had to be searched for.
    expect(catalog.hits.filter((h) => h.includes('query='))).toEqual([]);
    await add({ kind: 'listenbrainz-user', username: 'sam_lb', items: 'albums', period: 'all' }, { name: 'b' });
    await add({ kind: 'listenbrainz-playlist', playlist: `https://listenbrainz.org/playlist/${playlist}/`, items: 'albums' }, { name: 'c' });
    expect(library()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(monitored()).toEqual(['Alpha Second', 'Beta First', 'Gamma First']);
    const preview = (source: ListSource) => call('POST', '/settings/lists/preview', { source, maxPerRun: 1 });
    expect((await preview({ kind: 'listenbrainz-user', username: 'nobody', items: 'artists', period: 'all' })).json().message).toBe('ListenBrainz has no user with that name');
    expect((await preview({ kind: 'listenbrainz-playlist', playlist: id(9), items: 'artists' })).json().message).toContain('no public playlist');
  });

  it('reads MusicBrainz collections and series', async () => {
    const { add, call, catalog, library, monitored } = await setup();
    const [artists, releases, recordings, series] = [1, 2, 3, 4].map((n) => `cccccccc-0000-4000-8000-00000000000${n}`);
    catalog.collections.set(artists!, { type: 'artist', mbids: [ALPHA!.mbid] });
    catalog.collections.set(releases!, { type: 'release', mbids: [id(2, 2)] });
    catalog.collections.set(recordings!, { type: 'recording', mbids: [] });
    catalog.series.set(series!, [id(3, 1), id(4, 2)]);
    await add({ kind: 'musicbrainz-collection', collection: `https://musicbrainz.org/collection/${artists}` }, { name: 'a' });
    await add({ kind: 'musicbrainz-collection', collection: releases! }, { name: 'b' });
    await add({ kind: 'musicbrainz-series', series: series! }, { name: 'c' });
    expect(library()).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma']);
    expect(monitored()).toEqual(['Alpha Second', 'Beta Second', 'Delta Second', 'Gamma First']);
    const preview = (collection: string) => call('POST', '/settings/lists/preview', { source: { kind: 'musicbrainz-collection', collection }, maxPerRun: 1 });
    expect((await preview(recordings!)).json()).toMatchObject({ error: 'Unprocessable Entity', message: 'That collection holds something other than artists, albums, or releases.' });
    expect((await preview(id(9))).json().message).toBe('MusicBrainz has no public collection at that address');
  });

  it('reads an address, and never sends it back', async () => {
    const { call, request, app, library, lists } = await setup();
    const url = await serve((_, res) => res.end('# mine\nAlpha\nhttps://musicbrainz.org/artist/' + BETA!.mbid));
    const secret = `${url}/list.txt?token=hush`;
    const made = await call('POST', '/settings/lists', request({ kind: 'address', url: secret, items: 'artists' }));
    await app.lists.idle();
    expect(library()).toEqual(['Alpha', 'Beta']);
    expect(made.body).not.toContain('hush');
    const list = (await lists()).lists[0]!;
    expect(list.source).toEqual({ kind: 'address', host: new URL(url).host, items: 'artists' });
    // A change without an address keeps the saved one.
    const source: ListSource = { kind: 'address', items: 'artists' };
    expect((await call('PUT', `/settings/lists/${list.id}`, request(source, { maxPerRun: 1 }))).statusCode).toBe(200);
    expect((await call('POST', '/settings/lists/preview', { id: list.id, source, maxPerRun: 1 })).json<ListPreview>().total).toBe(2);
    expect((await call('POST', '/settings/lists', request(source, { name: 'Other' }))).statusCode).toBe(422);
  });

  it('gives artists the profile and music folder of the list', async () => {
    const { add, call, db, request } = await setup();
    const { id: profileId } = (await call('POST', '/profiles', { name: 'Small', qualities: ['mp3-320'], upgradeUntil: null })).json<{ id: number }>();
    await add(text('Alpha'), { profileId });
    expect(db.select().from(musicArtists).get()!.profileId).toBe(profileId);
    expect((await call('POST', '/settings/lists', request(text('Beta'), { name: 'x', profileId: 99 }))).statusCode).toBe(422);
    expect((await call('POST', '/settings/lists', request(text('Beta'), { name: 'x', rootFolderId: 99 }))).statusCode).toBe(422);
    expect((await call('POST', '/settings/lists', request(text('Beta')))).statusCode).toBe(409);
  });
});

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('addresses', () => {
  it('refuses other schemes, sign-ins, and cloud metadata', async () => {
    const resolve = async () => [{ address: '169.254.169.254' }];
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'nonsense', 'http://a:b@127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::ffff:169.254.169.254]/', 'http://metadata.google.internal/']) {
      await expect(checkAddress(url, resolve), url).rejects.toThrow();
    }
    await expect(checkAddress('https://sneaky.example/list', resolve)).rejects.toThrow('does not read lists from that address');
    await expect(checkAddress('http://192.168.1.5/list.txt')).resolves.toBeInstanceOf(URL);
  });

  it('follows redirects only to where it could have started', async () => {
    const base = await serve((req, res) => {
      const to = { '/ok': '/list', '/file': 'file:///etc/passwd', '/meta': 'http://169.254.169.254/', '/loop': '/loop' }[req.url!];
      if (to) return res.writeHead(302, { Location: to }).end();
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Alpha');
    });
    await expect(fetchList(`${base}/ok`)).resolves.toBe('Alpha');
    await expect(fetchList(`${base}/file`)).rejects.toThrow('http or https');
    await expect(fetchList(`${base}/meta`)).rejects.toThrow('does not read lists');
    await expect(fetchList(`${base}/loop`)).rejects.toThrow('too many times');
  });

  it('limits size and time, and never repeats what an address answered', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/big') return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end('x'.repeat(1024 * 1024 + 1));
      if (req.url === '/slow') return void res.writeHead(200, { 'Content-Type': 'text/plain' }).write('x');
      if (req.url === '/page') return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<p>internal</p>');
      return void res.writeHead(500).end('internal secret');
    });
    await expect(fetchList(`${base}/big`)).rejects.toThrow('too large');
    await expect(fetchList(`${base}/slow`, { timeoutMs: 100 })).rejects.toThrow('Could not read that address');
    await expect(fetchList(`${base}/page`)).rejects.toThrow('not a plain list');
    await expect(fetchList(`${base}/error`)).rejects.toThrow(/^That address answered with an error \(HTTP 500\)$/);
  });
});

describe('plain lists', () => {
  it('reads names, ids, and addresses, one on a line', () => {
    const entries = parsePlain(`\uFEFF# comment\r\nAlpha\r\n\r\n${id(1).toUpperCase()}\nhttps://musicbrainz.org/release/${id(2)}`, 'artists');
    expect(entries).toMatchObject([
      { kind: 'artist', mbid: null, name: 'Alpha' },
      { kind: 'artist', mbid: id(1) },
      { kind: 'album', mbid: null, releaseMbid: id(2) },
    ]);
    expect(parsePlain('A - B - C\nX\tY\nNo artist', 'albums')).toMatchObject([
      { artistName: 'A', name: 'B - C' },
      { artistName: 'X', name: 'Y' },
      { artistName: null, name: 'No artist' },
    ]);
  });

  it('reads JSON, whatever the fields are called', () => {
    const json = JSON.stringify([{ MusicBrainzId: id(1) }, { artistName: 'Alpha' }, 'Beta', 7, {}]);
    expect(parsePlain(json, 'artists').map((e) => e.mbid ?? e.name)).toEqual([id(1), 'Alpha', 'Beta']);
    expect(parsePlain('{"items":[{"artist":"A","title":"B"}]}', 'albums')).toMatchObject([{ artistName: 'A', name: 'B' }]);
  });
});
