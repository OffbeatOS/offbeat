import type { SearchBacklog, WantedResponse } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums } from '../src/db/schema.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
const setup = (options: Parameters<typeof acquisitionApp>[1] = {}) => acquisitionApp(cleanup, options);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const [FIRST, EP] = [BOC.albums[0]!, BOC.albums[2]!];

describe('GET /wanted', () => {
  it('lists what is missing and what could be better, with what the last search came to', async () => {
    const { db, call } = await setup();
    seedAlbum(db, GEOGADDI, { tracks: 3, files: 1, addedAt: ago(DAY), searchedAt: ago(HOUR), searchNote: 'Nothing found.' });
    seedAlbum(db, FIRST.mbid, { tracks: 2, files: 2, quality: 'mp3-320' });
    seedAlbum(db, EP.mbid, { tracks: 2, files: 2 });
    seedAlbum(db, 'not monitored', { monitored: false });
    seedAlbum(db, 'not out', { releaseDate: '2099' });

    const missing = (await call('GET', '/wanted')).json<WantedResponse>();
    expect(missing).toMatchObject({ total: 1, counts: { missing: 1, upgrade: 1 }, connected: true, automatic: true, backlog: { waiting: 0, finishesAt: null } });
    expect(missing.albums).toMatchObject([
      { mbid: GEOGADDI, artistName: BOC.name, kind: 'missing', trackFileCount: 1, trackCount: 3, searchNote: 'Nothing found.', state: null },
    ]);
    expect(Date.parse(missing.albums[0]!.nextSearchAt!)).toBeGreaterThan(Date.now() + 10 * HOUR);
    const upgrades = (await call('GET', '/wanted?kind=upgrade')).json<WantedResponse>();
    expect(upgrades.albums).toMatchObject([{ mbid: FIRST.mbid, quality: 'mp3-320', upgradeUntil: 'lossless' }]);
  });

  it('filters by words, sorts, and answers in pages', async () => {
    const { db, call } = await setup();
    for (const { mbid } of BOC.albums) seedAlbum(db, mbid);
    const titles = async (query: string) => (await call('GET', `/wanted?${query}`)).json<WantedResponse>().albums.map((a) => a.mbid);
    expect(await titles('q=geogaddi')).toEqual([GEOGADDI]);
    expect(await titles('')).toEqual([GEOGADDI, EP.mbid, FIRST.mbid]); // newest release first
    expect(await titles('sort=artist&limit=2')).toEqual([FIRST.mbid, EP.mbid]);
    expect(await titles('sort=artist&limit=2&offset=2')).toEqual([GEOGADDI]);
  });

  it('knows which albums are being dealt with already', async () => {
    const { db, call, start } = await setup();
    seedAlbum(db, GEOGADDI);
    seedAlbum(db, FIRST.mbid);
    await start();
    db.insert(downloads).values({ jobId: 'x', albumMbid: FIRST.mbid, albumTitle: '', artistMbid: '', artistName: '', releaseTitle: '', indexer: '', quality: '', status: 'blocked' }).run();
    const states = (await call('GET', '/wanted')).json<WantedResponse>().albums.map((a) => [a.mbid, a.state]);
    expect(states).toEqual([[GEOGADDI, 'downloading'], [FIRST.mbid, 'blocked']]);
    // Searching everything leaves both alone.
    expect((await call('POST', '/wanted/search', { kind: 'missing' })).json()).toMatchObject({ waiting: 0 });
  });

  it('stops looking for the albums it is told to', async () => {
    const { db, call } = await setup();
    seedAlbum(db, GEOGADDI);
    seedAlbum(db, FIRST.mbid);
    expect((await call('POST', '/wanted/unmonitor', { mbids: [GEOGADDI] })).statusCode).toBe(204);
    expect((await call('GET', '/wanted')).json<WantedResponse>().albums.map((a) => a.mbid)).toEqual([FIRST.mbid]);
    expect((await call('POST', '/wanted/unmonitor', { mbids: [] })).statusCode).toBe(400);
  });
});

describe('searching many albums', () => {
  it('takes them one at a time at a pace, longest waiting first, and says how long it takes', async () => {
    const { app, db, call, prowlarr } = await setup();
    prowlarr.state.results = () => [];
    seedAlbum(db, FIRST.mbid, { searchedAt: ago(5 * DAY) });
    seedAlbum(db, GEOGADDI);
    seedAlbum(db, EP.mbid, { searchedAt: ago(9 * DAY) });
    const searched = () => db.select().from(musicAlbums).all().filter((a) => a.searchedAt && a.searchedAt > ago(MINUTE)).map((a) => a.mbid);

    const res = await call('POST', '/wanted/search', { kind: 'missing' });
    expect(res.statusCode).toBe(202);
    const { waiting, finishesAt } = res.json<SearchBacklog>();
    expect(waiting).toBe(3);
    // The first one now, and the others two minutes apart.
    expect(Math.round((Date.parse(finishesAt!) - Date.now()) / MINUTE)).toBe(4);
    await app.acquisition.idle();
    expect(searched()).toEqual([GEOGADDI]);
    // Neither the clock nor a restart lets the next one through early.
    app.acquisition.tick();
    await app.acquisition.idle();
    expect(searched()).toEqual([GEOGADDI]);
    expect(app.acquisition.backlog().waiting).toBe(2);
    app.acquisition.tick(Date.now() + 3 * MINUTE);
    await app.acquisition.idle();
    expect(searched().sort()).toEqual([GEOGADDI, EP.mbid].sort());

    expect((await call('DELETE', '/wanted/search')).json()).toEqual({ waiting: 0, finishesAt: null });
    app.acquisition.tick(Date.now() + 6 * MINUTE);
    expect(app.acquisition.searching()).toEqual([]);
  });

  it('keeps to the daily limit, and counts it in the time it says', async () => {
    const { app, db, call } = await setup({ acquisition: { tickMs: null, gapMs: 0, dailyLimit: 2 } });
    seedAlbum(db, 'a', { searchedAt: ago(20 * HOUR) });
    seedAlbum(db, 'b', { searchedAt: ago(HOUR) });
    seedAlbum(db, GEOGADDI);
    const { finishesAt } = (await call('POST', '/wanted/search', { mbids: [GEOGADDI] })).json<SearchBacklog>();
    expect(app.acquisition.searching()).toEqual([]);
    expect(Math.round((Date.parse(finishesAt!) - Date.now()) / HOUR)).toBe(4);
  });

  it('goes on while automatic searching is off, and drops what is no longer wanted', async () => {
    const { app, db, call, prowlarr } = await setup();
    prowlarr.state.results = () => [];
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), searchAutomatically: false });
    const ids = BOC.albums.map((a) => seedAlbum(db, a.mbid).id);
    await call('POST', '/wanted/search', { kind: 'missing' });
    await app.acquisition.idle();
    const left = app.acquisition.waiting();
    expect(left).toHaveLength(2);
    db.update(musicAlbums).set({ monitored: false }).where(eq(musicAlbums.id, left[0]!)).run();
    app.acquisition.tick(Date.now() + 3 * MINUTE);
    expect(app.acquisition.searching()).toEqual([left[1]]);
    await app.acquisition.idle();
    expect(app.acquisition.waiting()).toEqual([]);
    expect(ids).toHaveLength(3);
  });

  it('an album keeps its place while the indexers are down', async () => {
    const { app, db, call, prowlarr } = await setup();
    prowlarr.state.results = () => 500;
    const { id } = seedAlbum(db, GEOGADDI);
    await call('POST', '/wanted/search', { mbids: [GEOGADDI] });
    await app.acquisition.idle();
    expect(app.acquisition.waiting()).toEqual([id]);
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) FLAC')];
    app.acquisition.tick(Date.now() + 31 * MINUTE);
    await app.acquisition.idle();
    expect(app.acquisition.waiting()).toEqual([]);
    expect(db.select().from(downloads).all()).toHaveLength(1);
  });

  it('is refused while nothing is connected', async () => {
    const { db, call } = await setup({ connect: false });
    seedAlbum(db, GEOGADDI);
    expect((await call('POST', '/wanted/search', { kind: 'missing' })).statusCode).toBe(409);
  });
});
