import type { AlbumReleases, IndexerTestResult, IndexersView } from '@offbeat/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloads, musicAlbums, settings } from '../src/db/schema.js';
import { SourceState } from '../src/indexers/backoff.js';
import { IndexerError, IndexerLimited } from '../src/indexers/source.js';
import { NewznabClient, normalizeNewznabUrl } from '../src/integrations/newznab/client.js';
import { parseXml } from '../src/integrations/newznab/xml.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { WORLD } from './fake-catalog.js';
import { seedAlbum } from './fake-music.js';
import { type FakePost, NEWZNAB_KEY, refusal, startFakeNewznab } from './fake-newznab.js';
import { NZBGET_LOGIN, startFakeNzbget } from './fake-nzbget.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const MINUTE = 60_000;
const FLAC = 'Boards of Canada - Geogaddi (2002) FLAC';
const MP3 = 'Boards of Canada - Geogaddi (2002) MP3 320';

/** The app with SABnzbd, some direct indexers called One, Two, and so on, and Prowlarr when asked for. */
async function setup({ indexers = 1, prowlarr = false } = {}) {
  const app = await acquisitionApp(cleanup, { connect: false });
  await app.connectSab();
  if (prowlarr) await app.connectProwlarr();
  const fakes = await Promise.all(Array.from({ length: indexers }, () => startFakeNewznab()));
  cleanup.push(...fakes.map((f) => () => f.close()));
  const body = (n: number, over: object = {}) => ({ name: ['One', 'Two', 'Three'][n]!, url: fakes[n]!.url, apiKey: NEWZNAB_KEY, categories: [3000], enabled: true, priority: 25, ...over });
  const add = (n: number, over: object = {}) => app.call('POST', '/settings/indexers', body(n, over));
  for (let n = 0; n < indexers; n++) expect((await add(n)).statusCode).toBe(201);
  const view = async () => (await app.call('GET', '/settings/indexers')).json<IndexersView>();
  return { ...app, fakes, one: fakes[0]!, two: fakes[1]!, body, add, view };
}
const message = (res: { json: <T>() => T }) => res.json<{ message: string }>().message;

describe('reading XML from an indexer', () => {
  it('reads elements, attributes, entities, and CDATA', () => {
    const root = parseXml(`<?xml version="1.0"?><!DOCTYPE rss><rss><!-- <x> --><a n:Url="x?a=1&amp;b=>">R&#38;B &lt;3 &unknown;</a><b><![CDATA[1 < 2 & so on]]></b><c/></rss>`)!;
    expect(root.children.map((c) => [c.name, c.text])).toEqual([['a', 'R&B <3 &unknown;'], ['b', '1 < 2 & so on'], ['c', '']]);
    expect(root.children[0]!.attrs.get('url')).toBe('x?a=1&b=>');
  });

  it('gives up quickly on what is meant to keep it busy', () => {
    const started = Date.now();
    expect(parseXml(`<rss ${'a'.repeat(5_000_000)}></rss>`)).toBeNull();
    expect(parseXml('<a>'.repeat(3_000_000))).toBeNull();
    expect(parseXml(`<rss>${'<a/>'.repeat(3_000_000)}</rss>`)).toBeNull();
    // As long as a tag may be, and the names of its attributes never end.
    expect(parseXml(`<rss>${`<b ${'a'.repeat(60_000)}/>`.repeat(50)}</rss>`)!.children).toHaveLength(50);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('answers null for what is cut off or not XML, however large', () => {
    for (const text of ['', 'hello', '<rss><channel>', '<rss', '<a></b>', '<!--', '<a><![CDATA[x</a>', '<!--'.repeat(200_000)]) expect(parseXml(text)).toBeNull();
  });
});

describe('a Newznab indexer', () => {
  it('takes addresses as people paste them', () => {
    expect(normalizeNewznabUrl(' https://api.example.com/ ')).toBe('https://api.example.com');
    expect(normalizeNewznabUrl('https://example.com/newznab/api?t=caps&apikey=x')).toBe('https://example.com/newznab');
    expect(() => normalizeNewznabUrl('example.com')).toThrow('full address');
    expect(() => normalizeNewznabUrl('ftp://example.com')).toThrow('http://');
  });

  it('never follows a download to a metadata service, nor names an address or key in an error', async () => {
    const fake = await startFakeNewznab();
    cleanup.push(() => fake.close());
    const client = new NewznabClient({ name: 'One', url: fake.url, apiKey: NEWZNAB_KEY, categories: [3000] });
    fake.state.results = () => [{ title: FLAC }];
    const [post] = await client.search('x');
    fake.state.redirect = 'http://169.254.169.254/latest/meta-data';
    await expect(client.file(post!)).rejects.toThrow('One gave a download address Offbeat cannot use');
    fake.state.redirect = null;
    fake.state.nzb = refusal(300, `No such item for ${NEWZNAB_KEY} at http://x/?apikey=1`);
    await expect(client.file(post!)).rejects.toThrow('One refused this download: No such item for (key) at (address)');
    await fake.close();
    const error = await client.search('x').catch((e: Error) => e);
    expect(String((error as Error).stack) + JSON.stringify(error)).not.toMatch(/fedcba|apikey/);
  });
});

describe('indexer settings', () => {
  it('are checked, stored encrypted, and never show the key', async () => {
    const { db, view, one, call } = await setup();
    const res = await call('GET', '/settings/indexers');
    expect(res.body).not.toContain(NEWZNAB_KEY);
    expect((await view()).indexers).toMatchObject([{ name: 'One', kind: 'newznab', url: one.url, keyEnding: 'mnop', categories: [3000], enabled: true, priority: 25, paused: null }]);
    const row = db.select().from(settings).all().find((r) => r.key === 'indexers')!;
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain(NEWZNAB_KEY);
  });

  it('refuses a wrong key with a readable 422 that does not repeat it, and saves nothing', async () => {
    const { add, view } = await setup({ indexers: 1 });
    const res = await add(0, { name: 'Other', apiKey: 'wrong-key' });
    expect(res.statusCode).toBe(422);
    expect(message(res)).toBe('Other rejected the API key: Incorrect user credentials ((key))');
    expect((await view()).indexers).toHaveLength(1);
    expect((await add(0, { name: 'one' })).statusCode).toBe(409);
    expect((await add(0, { name: 'X', categories: [] })).statusCode).toBe(400);
  });

  it('keeps the saved key for the same address only, also when testing', async () => {
    const { call, view, body, one } = await setup();
    const { id } = (await view()).indexers[0]!;
    const other = await startFakeNewznab();
    cleanup.push(() => other.close());
    const moved = { ...body(0), apiKey: undefined, url: other.url };
    expect((await call('PUT', `/settings/indexers/${id}`, moved)).statusCode).toBe(422);
    expect((await call('POST', '/settings/indexers/test', { ...moved, id })).statusCode).toBe(422);
    expect(other.state.keys).toEqual([]);
    one.state.results = () => [{ title: FLAC }];
    const tested = await call('POST', '/settings/indexers/test', { ...moved, url: `${one.url}/api`, id });
    expect(tested.json<IndexerTestResult>()).toEqual({
      hasPosts: true,
      categories: [{ id: 3000, name: 'Audio' }, { id: 3010, name: 'MP3' }, { id: 3040, name: 'Lossless' }],
    });
  });

  it('can be turned off and removed while it is down, but not turned on', async () => {
    const { app, call, view, body, one } = await setup();
    const { id } = (await view()).indexers[0]!;
    await one.close();
    expect(app.acquisition.ready()).toBe(true);
    expect((await call('PUT', `/settings/indexers/${id}`, body(0, { enabled: false }))).statusCode).toBe(200);
    expect(app.acquisition.ready()).toBe(false);
    expect((await call('PUT', `/settings/indexers/${id}`, body(0))).statusCode).toBe(422);
    expect((await call('DELETE', `/settings/indexers/${id}`)).json<IndexersView>().indexers).toEqual([]);
    expect((await call('DELETE', `/settings/indexers/${id}`)).statusCode).toBe(404);
  });

  it('saves one whose daily limit is used up: the key is right', async () => {
    const { add, one, view } = await setup();
    one.state.results = () => refusal(500, 'Request limit reached');
    expect((await add(0, { name: 'Again' })).statusCode).toBe(201);
    expect((await view()).indexers).toHaveLength(2);
  });
});

describe('searching several indexers', () => {
  it('works without Prowlarr, from search to download', async () => {
    const { start, one, sab, db } = await setup();
    one.state.results = () => [{ title: FLAC }];
    expect((await start()).statusCode).toBe(202);
    expect(one.state).toMatchObject({ queries: ['boards of canada geogaddi'], categories: ['3000', '3000'] });
    expect(sab.state.jobs.map((j) => j.name)).toEqual([FLAC]);
    expect(db.select().from(downloads).get()).toMatchObject({ indexer: 'One', releaseTitle: FLAC });
  });

  it('shows the same post once, from the preferred indexer, and keeps different posts apart', async () => {
    const { find, prowlarr, one, two, call, view, body } = await setup({ indexers: 2, prowlarr: true });
    const posted = new Date(Date.now() - 5 * 24 * 60 * MINUTE);
    const guid = 'https://details.example/abc';
    // The same indexer directly and through Prowlarr, and another that names and counts it a little differently.
    prowlarr.state.results = () => [offer(FLAC, { guid: `${guid}?apikey=other`, publishDate: posted.toISOString() })];
    one.state.results = () => [{ title: FLAC, guid, posted }];
    two.state.results = () => [
      { title: 'Boards.of.Canada.-.Geogaddi.(2002).FLAC', size: 57 * 1024 * 1024, posted: new Date(posted.getTime() + MINUTE) },
      { title: FLAC, guid: 'repost', posted: new Date() },
      { title: MP3 },
    ];
    const second = (await view()).indexers.find((i) => i.name === 'Two')!;
    await call('PUT', `/settings/indexers/${second.id}`, body(1, { priority: 1 }));
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    expect(res.body).not.toMatch(/apikey|http|fedcba/i);
    expect(res.json<AlbumReleases>().releases.map((r) => [r.indexer, r.quality]).sort()).toEqual([
      ['Two', 'lossless'],
      ['Two', 'lossless'],
      ['Two', 'mp3-320'],
    ]);
    expect((await find()).problems).toBeUndefined();
  });

  it('goes on without one that fails, and says so', async () => {
    const { find, one, two, prowlarr } = await setup({ indexers: 2, prowlarr: true });
    prowlarr.state.results = () => 500;
    one.state.results = () => '<html>Down for maintenance</html>';
    two.state.results = () => [{ title: FLAC }];
    const { releases, problems } = await find();
    expect(releases).toHaveLength(1);
    expect(problems).toHaveLength(2);
    expect(problems!.join()).toContain('Prowlarr returned an error');
    expect(problems!.join()).toContain('One answered, but not like a Newznab indexer');
  });

  it('is an error when none of them can be searched', async () => {
    const { call, one, two } = await setup({ indexers: 2 });
    one.state.results = () => ({ status: 500 });
    two.state.results = () => ({ status: 503 });
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    expect(res.statusCode).toBe(422);
    expect(message(res)).toBe('None of your indexers could be searched. One returned an error (HTTP 500). Two returned an error (HTTP 503).');
  });

  it('gets the file from another indexer with the same post when the first refuses', async () => {
    const { start, one, two, sab, db } = await setup({ indexers: 2 });
    one.state.results = () => [{ title: FLAC, guid: 'a' }];
    two.state.results = () => [{ title: FLAC, guid: 'b' }];
    one.state.nzb = refusal(501, 'Download limit reached');
    expect((await start()).statusCode).toBe(202);
    expect([one.state.downloads, two.state.downloads]).toEqual([['a'], ['b']]);
    expect(sab.state.jobs).toHaveLength(1);
    expect(db.select().from(downloads).get()).toMatchObject({ indexer: 'Two' });
  });

  it('leaves an indexer alone after a limit, for as long as it asks, and still searches the others', async () => {
    const { app, find, one, two, view } = await setup({ indexers: 2 });
    one.state.results = () => ({ status: 429, headers: { 'retry-after': '7200' } });
    two.state.results = () => [{ title: FLAC }];
    await find();
    const asked = one.state.queries.length;
    expect(asked).toBe(1);
    expect((await find()).problems).toEqual(['One allows no more searches for now.']);
    expect(one.state.queries).toHaveLength(asked);
    const { paused } = (await view()).indexers.find((i) => i.name === 'One')!;
    expect(Date.parse(paused!.until) - Date.now()).toBeGreaterThan(119 * MINUTE);
    // Kept across a restart.
    const key = app.indexers.sources().find((s) => s.name === 'One')!.key;
    expect(new SourceState(app.settings).paused(key, 'search')).toMatchObject({ limit: true });
  });
});

describe('backing off', () => {
  it('waits longer each time, forgives one failure, and starts over after a success', async () => {
    const { app } = await setup({ indexers: 0 });
    const state = new SourceState(app.settings);
    const minutes = () => Math.round(((state.paused('x', 'search', 0)?.until ?? 0) - 0) / MINUTE);
    const fail = (error: Error) => (state.failed('x', 'search', error, 0), minutes());
    const down = new IndexerError('down');
    expect([down, down, down, down].map(fail)).toEqual([0, 5, 10, 20]);
    state.succeeded('x', 'search');
    expect(fail(down)).toBe(0);
    state.succeeded('x', 'search');
    const limit = new IndexerLimited('limit', { startMs: 60 * MINUTE });
    expect([limit, limit, limit, limit, limit].map(fail)).toEqual([60, 120, 240, 360, 360]);
    expect(fail(new IndexerLimited('limit', { retryAfterMs: 1e12 }))).toBe(24 * 60);
  });

  it('a file that cannot be fetched pauses nothing, a download limit only downloads', async () => {
    const { app } = await setup({ indexers: 0 });
    const state = new SourceState(app.settings);
    for (let i = 0; i < 3; i++) state.failed('x', 'download', new IndexerError('gone'));
    expect(state.paused('x', 'download')).toBeNull();
    state.failed('x', 'download', new IndexerLimited('limit', { startMs: MINUTE }));
    expect(state.paused('x', 'download')).not.toBeNull();
    expect(state.paused('x', 'search')).toBeNull();
  });
});

describe('the check for new posts', () => {
  const news = (...posts: FakePost[]) => (query: string) => (query ? [] : posts);

  it('downloads a wanted album with one request per indexer, and does not look at a post twice', async () => {
    const { app, db, one, two, prowlarr, sab, catalog, view } = await setup({ indexers: 2, prowlarr: true });
    seedAlbum(db, GEOGADDI, { searchedAt: new Date() }); // its next search is a while away
    const others = Array.from({ length: 98 }, (_, i) => ({ title: `Somebody Else - Record ${i} FLAC` }));
    one.state.results = news(...others, { title: FLAC }, { title: MP3 });
    two.state.results = news({ title: FLAC, guid: 'elsewhere' });
    prowlarr.state.results = () => [];
    const before = catalog.hits.length;
    await app.newPosts.check();
    expect([one.state.queries, two.state.queries, prowlarr.state.queries]).toEqual([[''], [''], ['']]);
    expect(catalog.hits).toHaveLength(before);
    expect(sab.state.jobs.map((j) => j.name)).toEqual([FLAC]);
    expect(db.select().from(downloads).get()).toMatchObject({ automatic: true, albumMbid: GEOGADDI });
    expect((await view()).newPosts).toMatchObject({ error: null, checkedAt: expect.any(String) as string });

    db.delete(downloads).run();
    await app.newPosts.check();
    expect(one.state.queries).toEqual(['', '']);
    expect(sab.state.jobs).toHaveLength(1);
  });

  it('keeps to the picking rules: what is owned, monitored, accepted, and sure', async () => {
    const { app, db, one, sab } = await setup();
    const [owned, geogaddi, ep] = BOC.albums;
    seedAlbum(db, owned!.mbid, { tracks: 2, files: 2 });
    seedAlbum(db, geogaddi!.mbid, { monitored: false });
    seedAlbum(db, ep!.mbid);
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), qualities: ['lossless'] });
    one.state.results = news(
      { title: `Boards of Canada - ${owned!.title} (1998) FLAC` },
      { title: FLAC },
      { title: `Boards of Canada - ${ep!.title} (2000) MP3 320` },
      { title: `Boards of Canada - ${ep!.title} Live Somewhere Else Entirely FLAC` },
    );
    await app.newPosts.check();
    expect(sab.state.jobs).toEqual([]);
  });

  it('replaces what is below the quality limit', async () => {
    const { app, db, one, sab } = await setup();
    seedAlbum(db, GEOGADDI, { tracks: 2, files: 2, quality: 'mp3-320' });
    one.state.results = news({ title: MP3 }, { title: FLAC });
    await app.newPosts.check();
    expect(sab.state.jobs.map((j) => j.name)).toEqual([FLAC]);
  });

  it('knows an album from one song of it, by loading its track list once', async () => {
    const { app, db, one, sab, fake } = await setup();
    const album = seedAlbum(db, GEOGADDI, { tracks: 3 });
    db.$client.prepare('update music_tracks set duration_ms = 300000 where album_id = ?').run(album.id);
    const [bibio] = WORLD[1]!.albums;
    seedAlbum(db, bibio!.mbid);
    one.state.results = news({ title: FLAC, size: 3e6 }, { title: 'Bibio - Ambivalence Avenue (2009) FLAC' });
    await app.newPosts.check();
    expect(sab.state.jobs.map((j) => j.name)).toEqual(['Bibio - Ambivalence Avenue (2009) FLAC']);
    expect(fake.ensured).toEqual([bibio!.mbid]);
  });

  it('looks at a post again when the download client was down', async () => {
    const { app, db, one, sab, view } = await setup();
    seedAlbum(db, GEOGADDI);
    one.state.results = news({ title: FLAC });
    sab.state.down = true;
    await app.newPosts.check();
    expect((await view()).newPosts.error).toContain('could not be sent to the download client');
    sab.state.down = false;
    await app.newPosts.check();
    expect(sab.state.jobs).toHaveLength(1);
    expect((await view()).newPosts.error).toBeNull();
  });

  it('sends a new post to the next download client when the first is down, and waits when all are', async () => {
    const { app, db, one, sab, call, view } = await setup();
    const nzbget = await startFakeNzbget();
    cleanup.push(() => nzbget.close());
    const body = { kind: 'nzbget', name: 'NZBGet', url: nzbget.url, ...NZBGET_LOGIN, category: 'music', priority: 2, enabled: true, pathMap: null };
    expect((await call('POST', '/settings/download-clients', body)).statusCode).toBe(201);
    seedAlbum(db, GEOGADDI);
    one.state.results = news({ title: FLAC });
    sab.state.down = nzbget.state.down = true;
    await app.newPosts.check();
    expect((await view()).newPosts.error).toContain('could not be sent to the download client');
    nzbget.state.down = false;
    await app.newPosts.check();
    expect(nzbget.state.queue.map((item) => item.NZBName)).toEqual([FLAC]);
    expect(sab.state.added).toBe(0);
  });

  it('leaves results somebody is looking at as they are', async () => {
    const { app, db, one, find, download, sab } = await setup();
    seedAlbum(db, GEOGADDI);
    one.state.results = (query) => (query ? [{ title: MP3 }] : [{ title: 'Boards of Canada - Geogaddi (2002) OGG' }]);
    const { releases } = await find();
    await app.newPosts.check();
    expect((await download(releases[0]!.id)).statusCode).toBe(202);
    expect(sab.state.jobs.map((j) => j.name)).toEqual([MP3]);
  });

  it('runs every 15 minutes by what the database says, and only when Offbeat searches by itself', async () => {
    const { app, db, one } = await setup();
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), searchAutomatically: false });
    await app.newPosts.tick();
    expect(one.state.queries).toEqual([]);
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), searchAutomatically: true });
    await app.newPosts.tick();
    await app.newPosts.tick(Date.now() + 14 * MINUTE);
    expect(one.state.queries).toEqual(['']);
    await app.newPosts.tick(Date.now() + 16 * MINUTE);
    expect(one.state.queries).toEqual(['', '']);
    expect(db.select().from(musicAlbums).all()).toEqual([]);
  });

  it('does not ask an indexer that is paused', async () => {
    const { app, one, view } = await setup();
    one.state.results = () => refusal(500, 'Request limit reached');
    await app.newPosts.check();
    await app.newPosts.check();
    expect(one.state.queries).toHaveLength(1);
    expect((await view()).newPosts.error).toBe('One allows no more searches for now: Request limit reached');
  });
});
