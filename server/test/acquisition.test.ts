import { desc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums, musicHistory, releaseBlocklist } from '../src/db/schema.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
const setup = (options: Parameters<typeof acquisitionApp>[1] = {}) => acquisitionApp(cleanup, options);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number) => new Date(Date.now() - ms);
const flac = (n: number) => offer('Boards of Canada - Geogaddi (2002) FLAC', { guid: `post-${n}`, downloadUrl: undefined });

describe('searching for albums', () => {
  it('downloads the best release by itself, and Activity follows along', async () => {
    const { app, db, sab, prowlarr, poll } = await setup();
    const album = seedAlbum(db, GEOGADDI);
    prowlarr.state.results = () => [
      offer('Boards of Canada - Geogaddi (2002) MP3 320'),
      offer('Boards of Canada - Geogaddi (2002) FLAC'),
      offer('Boards of Canada - Geogaddi CD1 (2002) FLAC'),
    ];
    app.acquisition.search([album.id]);
    expect(app.acquisition.searching()).toEqual([album.id]);
    await app.activity.refresh();
    expect(app.activity.current().inProgress[0]).toMatchObject({ id: `search:${album.id}`, state: 'searching', albumTitle: 'Geogaddi', source: 'Found by Offbeat' });
    const snap = await poll();
    expect(sab.state.jobs.map((j) => j.name)).toEqual(['Boards of Canada - Geogaddi (2002) FLAC']);
    expect(snap.inProgress).toMatchObject([{ state: 'queued', source: 'Found by Offbeat' }]);
    expect(db.select().from(downloads).get()).toMatchObject({ automatic: true, quality: 'lossless', status: 'active' });
    expect(db.select().from(musicHistory).get()).toMatchObject({ event: 'grabbed', detail: 'Boards of Canada - Geogaddi (2002) FLAC' });
    expect(db.select().from(musicAlbums).get()!.searchedAt).not.toBeNull();
  });

  it('does nothing, quietly, until Prowlarr and SABnzbd are both connected', async () => {
    const { app, db, connectProwlarr, prowlarr } = await setup({ connect: false });
    const { id } = seedAlbum(db, GEOGADDI);
    app.acquisition.search([id]);
    expect(app.acquisition.searching()).toEqual([]);
    await connectProwlarr();
    app.acquisition.search([id]);
    app.acquisition.tick();
    expect(app.acquisition.searching()).toEqual([]);
    expect(prowlarr.state.queries).toEqual([]);
    expect(app.activity.current().error).toBeNull();
  });

  it('spends no search on an album that is good enough, is not out yet, or is already downloading', async () => {
    const { app, db, prowlarr, start } = await setup();
    const done = seedAlbum(db, BOC.albums[0]!.mbid, { tracks: 2, files: 2 });
    const future = seedAlbum(db, BOC.albums[2]!.mbid, { releaseDate: '2099-01-01' });
    const going = seedAlbum(db, GEOGADDI);
    await start();
    prowlarr.state.queries = [];
    app.acquisition.search([done.id, future.id, going.id, 999]);
    await app.acquisition.idle();
    expect(prowlarr.state.queries).toEqual([]);
  });

  it('goes on to the next release when an indexer or SABnzbd refuses one', async () => {
    const { app, db, prowlarr, sab } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    prowlarr.state.results = () => [flac(1), offer('Boards of Canada - Geogaddi (2002) FLAC', { age: 900 })];
    app.acquisition.search([id]); // the first one has no address to fetch
    await app.acquisition.idle();
    expect(sab.state.jobs).toHaveLength(1);
    expect(db.select().from(releaseBlocklist).all()).toEqual([]);

    db.delete(downloads).run();
    sab.state.refuse = true;
    app.acquisition.search([id]);
    await app.acquisition.idle();
    expect(db.select().from(releaseBlocklist).all()).toMatchObject([{ albumMbid: GEOGADDI, reason: 'SABnzbd would not take it' }]);
  });

  it('stops everything when Prowlarr is down, says so, and does not count it as a search', async () => {
    const { app, db, prowlarr, poll } = await setup();
    const ids = BOC.albums.map((a) => seedAlbum(db, a.mbid).id);
    prowlarr.state.results = () => 500;
    app.acquisition.search(ids);
    const snap = await poll();
    expect(prowlarr.state.queries).toHaveLength(1);
    expect(snap.error).toContain('Prowlarr returned an error');
    expect(db.select().from(musicAlbums).all().every((a) => a.searchedAt === null)).toBe(true);
    app.acquisition.tick(); // paused
    expect(app.acquisition.searching()).toEqual([]);
  });

  it('SABnzbd being down does not use up the album\'s turn', async () => {
    const { app, db, sab } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    sab.state.down = true;
    app.acquisition.search([id]);
    await app.acquisition.idle();
    expect(app.acquisition.error).toContain('SABnzbd');
    expect(db.select().from(musicAlbums).get()!.searchedAt).toBeNull();
  });
});

describe('the schedule', () => {
  it('knows which albums are due, and what goes first', async () => {
    const { app, db } = await setup();
    const today = new Date().toISOString().slice(0, 10);
    const long = { addedAt: ago(100 * DAY) };
    const seed = (mbid: string, over: Parameters<typeof seedAlbum>[2]) => seedAlbum(db, mbid, { ...long, title: mbid, ...over }).id;
    const upgrade = seed('upgrade', { tracks: 2, files: 2, quality: 'mp3-320', filesAddedAt: ago(20 * DAY) });
    const never = seed('never', {});
    const partial = seed('partial', { tracks: 3, files: 1, searchedAt: ago(50 * DAY) });
    const fresh = seed('fresh', { releaseDate: today, searchedAt: ago(5 * DAY) });
    seed('unmonitored', { monitored: false });
    seed('complete', { tracks: 2, files: 2 });
    seed('future', { releaseDate: '2099' });
    seed('searched lately', { searchedAt: ago(10 * DAY) }); // wanted 100 days, so its wait is a month
    expect(app.acquisition.due().map((a) => a.id)).toEqual([fresh, never, partial, upgrade]);

    db.insert(downloads).values({ jobId: 'x', albumMbid: 'never', albumTitle: '', artistMbid: '', artistName: '', releaseTitle: '', indexer: '', quality: '', status: 'blocked' }).run();
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), upgradeUntil: null });
    expect(app.acquisition.due().map((a) => a.id)).toEqual([fresh, partial]);
  });

  it('leaves the albums of an unmonitored artist alone', async () => {
    const { app, db } = await setup();
    seedAlbum(db, GEOGADDI, { artistMonitored: false });
    expect(app.acquisition.due()).toEqual([]);
  });

  it('searches one album at a time, spaced out by what the database says, so a restart is no burst', async () => {
    const { app, db, prowlarr } = await setup();
    prowlarr.state.results = () => [];
    for (const album of BOC.albums) seedAlbum(db, album.mbid);
    const searched = () => db.select().from(musicAlbums).all().filter((a) => a.searchedAt).length;
    app.acquisition.tick();
    expect(app.acquisition.searching()).toHaveLength(1);
    await app.acquisition.idle();
    expect(searched()).toBe(1);
    app.acquisition.tick(); // as after a restart: nothing in memory says to wait
    await app.acquisition.idle();
    expect(searched()).toBe(1);
    app.acquisition.tick(Date.now() + 16 * MINUTE);
    await app.acquisition.idle();
    expect(searched()).toBe(2);
  });

  it('holds off after a day\'s worth of searches, except for what just came out', async () => {
    const { app, db, prowlarr } = await setup({ acquisition: { tickMs: null, dailyLimit: 1 } });
    prowlarr.state.results = () => [];
    seedAlbum(db, BOC.albums[0]!.mbid, { searchedAt: ago(20 * MINUTE) });
    seedAlbum(db, GEOGADDI);
    app.acquisition.tick();
    expect(app.acquisition.searching()).toEqual([]);
    const fresh = seedAlbum(db, BOC.albums[2]!.mbid, { releaseDate: new Date().toISOString().slice(0, 10) });
    app.acquisition.tick();
    expect(app.acquisition.searching()).toEqual([fresh.id]);
    await app.acquisition.idle();
  });

  it('is off when automatic searching is, also for albums that newly appear', async () => {
    const { app, db } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), searchAutomatically: false });
    app.acquisition.tick();
    app.acquisition.newAlbums([id]);
    expect(app.acquisition.searching()).toEqual([]);
    app.acquisition.search([id]); // someone asking still works
    expect(app.acquisition.searching()).toEqual([id]);
    await app.acquisition.idle();
  });

  it('never fetches the same release again for an album it left incomplete', async () => {
    const { app, db, finish, poll } = await setup();
    const album = seedAlbum(db, GEOGADDI, { tracks: 3, files: 1 });
    app.acquisition.search([album.id]);
    await app.acquisition.idle();
    finish();
    expect((await poll()).completed).toHaveLength(1); // and two tracks are still missing
    app.acquisition.search([album.id]);
    await app.acquisition.idle();
    expect(db.select().from(downloads).all()).toHaveLength(1);
  });

  it('leaves a cancelled release alone, until somebody asks', async () => {
    const { app, db, call, poll, sab, prowlarr } = await setup();
    const album = seedAlbum(db, GEOGADDI);
    app.acquisition.tick();
    await app.acquisition.idle();
    const { id } = (await poll()).inProgress[0]!;
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(202);
    prowlarr.state.queries = [];
    db.update(musicAlbums).set({ searchedAt: ago(DAY), addedAt: ago(2 * DAY) }).run();
    app.acquisition.tick();
    await app.acquisition.idle();
    expect(prowlarr.state.queries).not.toEqual([]);
    expect(sab.state.jobs).toEqual([]);
    app.acquisition.search([album.id]);
    await app.acquisition.idle();
    expect(sab.state.jobs).toHaveLength(1);
  });
});

describe('after a failed download', () => {
  it('blocklists the release and tries others, but gives up for the day after four', async () => {
    const { app, db, sab, prowlarr, fail, poll } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    prowlarr.state.results = () => [1, 2, 3, 4, 5, 6, 7].map((n) => offer('Boards of Canada - Geogaddi (2002) FLAC', { guid: `post-${n}` }));
    app.acquisition.search([id]);
    await app.acquisition.idle();
    for (let i = 0; i < 6; i++) {
      if (sab.state.jobs.some((j) => !j.finished)) fail();
      await poll();
    }
    expect(sab.state.jobs).toHaveLength(4);
    const failed = db.select().from(releaseBlocklist).all();
    expect(new Set(failed.map((r) => r.releaseId)).size).toBe(4);
    expect(failed[0]).toMatchObject({ reason: 'Aborted, cannot be completed' });
    expect(db.select().from(musicHistory).where(eq(musicHistory.event, 'failed')).all()).toHaveLength(4);
    expect((await poll()).attention).toMatchObject([{ state: 'failed', canRetry: true }]);
    expect(db.select().from(downloads).orderBy(desc(downloads.id)).all().map((d) => d.status)).toEqual(['failed', 'dismissed', 'dismissed', 'dismissed']);
  });

  it('leaves a release picked by hand at that, unless its album is monitored', async () => {
    const { db, prowlarr, start, fail, poll, sab } = await setup();
    prowlarr.state.results = () => [1, 2].map((n) => offer('Boards of Canada - Geogaddi (2002) FLAC', { guid: `post-${n}` }));
    await start();
    fail();
    await poll();
    expect(sab.state.jobs).toHaveLength(1);
    seedAlbum(db, GEOGADDI);
    db.delete(downloads).run();
    db.delete(releaseBlocklist).run();
    await start();
    fail();
    await poll();
    expect(sab.state.jobs).toHaveLength(3);
  });
});
