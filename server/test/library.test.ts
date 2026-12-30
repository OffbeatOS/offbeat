import type { LibraryResponse, ScanStatus } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { musicArtists } from '../src/db/schema.js';
import { ArtworkCache } from '../src/library/artwork.js';
import { ImageUrls } from '../src/library/image-urls.js';
import { Library } from '../src/library/library.js';
import { OtherCovers } from '../src/library/other-covers.js';
import { type CatalogArtist, WORLD, track } from './fake-catalog.js';
import { tmpImageDir } from './helpers.js';
import { addToLibrary } from './library-fixture.js';

const BOC = WORLD[0]!;
const PHOTO = 'https://cdn-images.dzcdn.net/images/artist/1/500x500.jpg';
const silentLog = { debug() {}, info() {}, warn() {} } as unknown as FastifyBaseLogger;
afterEach(() => vi.unstubAllGlobals());

/** A signed-in admin with an empty library. */
async function setup() {
  const db = openDatabase(':memory:');
  const imageCacheDir = tmpImageDir();
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir,
    webRoot: null,
    logger: false,
    activity: { autoStart: false },
    discovery: { schedule: null },
    metadata: { autoStart: false },
  });
  const admin = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { username: 'admin', password: randomBytes(12).toString('base64url') },
  });
  const cookie = `offbeat_session=${admin.cookies.find((c) => c.name === 'offbeat_session')?.value}`;
  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { app, db, call, imageCacheDir };
}

/** Public image hosts answer with a picture; returns the URLs asked for. */
function stubImages() {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    return new Response(Buffer.alloc(400, 1), { headers: { 'content-type': 'image/jpeg' } });
  });
  return asked;
}

describe('library', () => {
  it('lists artists with their genres, album counts, missing albums, and size', async () => {
    const { db, call } = await setup();
    const [first, second] = BOC.albums;
    const { artist } = addToLibrary(db, BOC, { monitorAlbums: 'all', files: [first!.mbid] });
    addToLibrary(db, WORLD[1], { monitored: false, monitorAlbums: 'all' });

    const { artists, sync } = (await call('GET', '/library')).json<LibraryResponse>();
    expect(sync).toEqual({ state: 'ok', lastSyncedAt: null, error: null });
    expect(artists).toHaveLength(2);
    expect(artists[0]).toEqual({
      id: artist.id,
      mbid: BOC.mbid,
      name: 'Boards of Canada',
      sortName: 'Boards of Canada',
      monitored: true,
      addedAt: artist.addedAt.toISOString(),
      albumCount: 3,
      missingAlbums: 2,
      sizeOnDisk: 60_000_000,
      genres: ['idm', 'electronic'],
      imageUrl: null,
    });
    // Nothing is missing by an artist that is not monitored.
    expect(artists[1]).toMatchObject({ albumCount: 1, missingAlbums: 0, sizeOnDisk: 0 });
    expect(second).toBeDefined();
  });

  it('counts only the usual types and what there are files for, and nothing unreleased as missing', () => {
    const db = openDatabase(':memory:');
    const make = (n: number, type: string, secondaryTypes: string[], date = '2001-01-01') => {
      const mbid = `33333333-0000-4000-8000-00000000000${n}`;
      return { mbid, title: `${type} ${n}`, type, secondaryTypes, date, tracks: [track(mbid, 1, 'One', 60)] };
    };
    const artist: CatalogArtist = {
      mbid: '33333333-0000-4000-8000-000000000000',
      name: 'Prolific',
      albums: [
        make(1, 'Album', []),
        make(2, 'Album', ['Compilation']),
        make(3, 'Album', ['Live']),
        make(4, 'Single', []),
        make(5, 'Album', ['Live']),
        make(6, 'Album', [], '2999-01-01'),
      ],
    };
    addToLibrary(db, artist, { monitorAlbums: 'all', files: [artist.albums[4]!.mbid] });
    // 1, 2, and 6 by type, and 5 for its files. Missing: 1 to 4.
    expect(new Library(db).read().artists[0]).toMatchObject({ albumCount: 4, missingAlbums: 4 });
  });

  it('shows the scan of the music folders as its sync', () => {
    const db = openDatabase(':memory:');
    let scan: ScanStatus | null = null;
    const library = new Library(db, () => scan);
    expect(library.read().sync.state).toBe('never');
    const finishedAt = '2026-01-01T00:00:00.000Z';
    const states = { running: 'syncing', done: 'ok', failed: 'error' } as const;
    for (const [state, shown] of Object.entries(states)) {
      scan = { state, finishedAt, error: state === 'failed' ? 'No such folder' : null } as ScanStatus;
      expect(library.read().sync).toEqual({ state: shown, lastSyncedAt: finishedAt, error: state === 'failed' ? 'No such folder' : null });
    }
  });

  it('is readable by any signed-in user, but not anonymously', async () => {
    const { app } = await setup();
    expect((await app.inject('/api/v1/library')).statusCode).toBe(401);
  });
});

describe('artist photos', () => {
  it('come through Offbeat, with a new address when the photo changes, and are kept nowhere', async () => {
    const { db, call, imageCacheDir } = await setup();
    const { artist } = addToLibrary(db);
    const setPhoto = (imageUrl: string) => db.update(musicArtists).set({ imageUrl }).where(eq(musicArtists.id, artist.id)).run();
    const photoUrl = async () => (await call('GET', '/library')).json<LibraryResponse>().artists[0]!.imageUrl!;
    setPhoto(PHOTO);
    const asked = stubImages();

    const url = await photoUrl();
    expect(url).toMatch(/^api\/v1\/images\/artist\/\d+\?v=[0-9a-f]{16}$/);
    const first = await call('GET', `/${url.replace('api/v1/', '')}`);
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('image/jpeg');
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    await call('GET', `/${url.replace('api/v1/', '')}`);
    expect(asked).toEqual([PHOTO, PHOTO]);

    setPhoto(PHOTO.replace('/1/', '/2/'));
    const changed = await photoUrl();
    expect(changed).not.toBe(url);
    await call('GET', `/${changed.replace('api/v1/', '')}`);
    expect(asked.at(-1)).toBe(PHOTO.replace('/1/', '/2/'));
    expect(readdirSync(imageCacheDir).filter((f) => f.includes('artist'))).toEqual([]);
  });

  it('are 404 for artists without one, and need a session', async () => {
    const { app, db, call } = await setup();
    const { artist } = addToLibrary(db);
    expect((await call('GET', `/images/artist/${artist.id}`)).statusCode).toBe(404);
    expect((await call('GET', '/images/artist/999')).statusCode).toBe(404);
    expect((await app.inject(`/api/v1/images/artist/${artist.id}`)).statusCode).toBe(401);
  });

  it('evicts the least recently used images past the size cap', async () => {
    const dir = tmpImageDir();
    stubImages();
    const cache = new ArtworkCache(dir, silentLog, 1000); // room for two 400 byte images
    for (const id of [1, 2, 1, 3]) {
      await cache.artist({ id, imageUrl: 'https://archive.org/photo.jpg' });
      await new Promise((r) => setTimeout(r, 5));
    }
    // 1 was used again, so 2 was the oldest.
    expect(readdirSync(dir).filter((f) => f.startsWith('artist-')).map((f) => f.split('-')[1]).sort()).toEqual(['1', '3']);
    expect(await cache.size()).toBeLessThanOrEqual(1000);
  });
});

describe('image endpoint hardening', () => {
  it.each(['0', '-1', '1e3', '0x10', '1.0', '99999999999', 'abc'])('rejects artist id %j', async (id) => {
    const { call } = await setup();
    expect((await call('GET', `/images/artist/${id}`)).statusCode).toBe(400);
  });

  it('only proxies remote images that Offbeat signed', async () => {
    const { app, call } = await setup();
    const signed = app.imageUrls.remote('https://coverartarchive.org/release-group/abc/front-250')!;
    const url = new URL(signed, 'http://offbeat/');
    const u = url.searchParams.get('u')!;
    const s = url.searchParams.get('s')!;

    // Tampered signature, or a signature moved onto a different URL: refused before any fetch.
    const other = Buffer.from('https://coverartarchive.org/release-group/other/front-250').toString('base64url');
    expect((await call('GET', `/images/remote?u=${u}&s=${'A'.repeat(22)}`)).statusCode).toBe(404);
    expect((await call('GET', `/images/remote?u=${other}&s=${s}`)).statusCode).toBe(404);
    expect((await call('GET', `/images/remote?u=${u}&s=short`)).statusCode).toBe(400);
    // Needs a session like everything else.
    expect((await app.inject(`/api/v1/images/remote?u=${u}&s=${s}`)).statusCode).toBe(401);
  });

  it('never signs URLs outside the allowlist', () => {
    const urls = new ImageUrls(randomBytes(32));
    for (const bad of [
      'http://coverartarchive.org/x.jpg',
      'https://evil.example/x.jpg',
      'https://coverartarchive.org.evil.example/x.jpg',
      'https://user:pass@coverartarchive.org/x.jpg',
      'https://coverartarchive.org:8443/x.jpg',
      'https://127.0.0.1/x.jpg',
      'file:///etc/passwd',
    ]) {
      expect(urls.remote(bad), bad).toBeNull();
    }
    expect(urls.remote('https://ia800.us.archive.org/x.jpg')).not.toBeNull();
    expect(urls.remote(PHOTO)).not.toBeNull();
  });

  it('stops following a redirect that leaves the allowlist', async () => {
    const { isAllowedImageUrl } = await import('../src/library/remote-image.js');
    expect(isAllowedImageUrl('https://archive.org/download/x.jpg')).toBe(true);
    expect(isAllowedImageUrl('https://archive.org.evil.example/x.jpg')).toBe(false);
  });
});

describe('album covers', () => {
  const MBID = 'c73833e3-384c-36fd-97a2-762a858dbff4';

  /** Cover Art Archive answers with `caa`; returns the URLs it was asked for. */
  function stubCoverArtArchive(caa: 'hit' | 'miss') {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      if (caa === 'miss' || !url.startsWith('https://coverartarchive.org/')) return new Response(null, { status: 404 });
      return new Response(Buffer.from('caa cover'), { headers: { 'content-type': 'image/jpeg' } });
    });
    return asked;
  }

  it('come from Cover Art Archive', async () => {
    const asked = stubCoverArtArchive('hit');
    const art = await new ArtworkCache(tmpImageDir(), silentLog).album(MBID);
    expect(art?.body.toString()).toBe('caa cover');
    expect(asked).toEqual([`https://coverartarchive.org/release-group/${MBID}/front-250`]);
  });

  it('are not asked for again right away when there is none', async () => {
    const asked = stubCoverArtArchive('miss');
    const cache = new ArtworkCache(tmpImageDir(), silentLog);
    expect(await cache.album(MBID)).toBeNull();
    expect(await cache.album(MBID)).toBeNull();
    expect(asked).toHaveLength(1);
  });

  const DEEZER = 'https://cdn-images.dzcdn.net/images/cover/1/250x250.jpg';
  const picture = (text: string) => new Response(Buffer.from(text), { headers: { 'content-type': 'image/jpeg' } });

  it('come from elsewhere while Cover Art Archive is slow, whose own cover replaces that when it arrives', async () => {
    let arrive = () => {};
    vi.stubGlobal('fetch', (url: string) => (url === DEEZER ? Promise.resolve(picture('other')) : new Promise((resolve) => (arrive = () => resolve(picture('archive'))))));
    const cache = new ArtworkCache(tmpImageDir(), silentLog, undefined, async () => DEEZER, 10);
    expect((await cache.album(MBID))?.body.toString()).toBe('other');
    arrive();
    await vi.waitFor(async () => expect((await cache.album(MBID))?.body.toString()).toBe('archive'));
  });

  it('come from elsewhere when Cover Art Archive has none', async () => {
    vi.stubGlobal('fetch', async (url: string) => (url === DEEZER ? picture('other') : new Response(null, { status: 404 })));
    expect((await new ArtworkCache(tmpImageDir(), silentLog, undefined, async () => DEEZER).album(MBID))?.body.toString()).toBe('other');
  });

  it('are never saved when they come from Deezer, and the archive is not asked each time', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => (asked.push(url), url === DEEZER ? picture('other') : new Response(null, { status: 404 })));
    const dir = tmpImageDir();
    const cache = new ArtworkCache(dir, silentLog, undefined, async () => DEEZER);
    for (let i = 0; i < 2; i++) expect(await cache.album(MBID)).toMatchObject({ passing: true });
    expect(await cache.remote(DEEZER)).toMatchObject({ passing: true });
    expect(await cache.artist({ id: 1, imageUrl: DEEZER })).toMatchObject({ passing: true });
    expect(asked.filter((url) => url !== DEEZER)).toHaveLength(1);
    cache.warmAlbums(['00000000-0000-4000-8000-000000000001']);
    await vi.waitFor(() => expect(asked.filter((url) => url !== DEEZER)).toHaveLength(2));
    expect(asked.filter((url) => url === DEEZER)).toHaveLength(4);
    expect(await cache.size()).toBe(0);
    expect(readdirSync(dir)).toEqual(['.kept-sources-only']);
  });

  it('that an earlier version saved are removed once, since they may be from Deezer', async () => {
    const dir = tmpImageDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `album-${MBID}.jpg`), 'old');
    stubCoverArtArchive('hit');
    expect((await new ArtworkCache(dir, silentLog).album(MBID))?.body.toString()).toBe('caa cover');
    // Kept from then on, also after a restart.
    const asked = stubCoverArtArchive('miss');
    expect((await new ArtworkCache(dir, silentLog).album(MBID))?.body.toString()).toBe('caa cover');
    expect(asked).toEqual([]);
  });

  it('are asked for again soon after a source was in trouble', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let busy = true;
      vi.stubGlobal('fetch', async () => (busy ? new Response(null, { status: 503 }) : picture('archive')));
      const cache = new ArtworkCache(tmpImageDir(), silentLog);
      expect(await cache.album(MBID)).toBeNull();
      busy = false;
      vi.setSystemTime(Date.now() + 31_000);
      expect((await cache.album(MBID))?.body.toString()).toBe('archive');
    } finally {
      vi.useRealTimers();
    }
  });

  it('are found on Deezer by exactly this artist and title', async () => {
    const asked: string[] = [];
    const album = (title: string, name: string, cover: string) => ({ id: 1, title, artist: { name }, cover_medium: cover });
    const covers = new OtherCovers(openDatabase(':memory:'), { searchAlbums: async (artist, title) => (asked.push(`${artist} ${title}`), [
      album('Evil Empire', 'Somebody Else', 'wrong'), album('Evil Empire (Live)', 'Rage Against the Machine', 'live'), album('Evil Empire', 'Rage Against The Machine', 'right'),
    ]) });
    expect(await covers.find(MBID)).toBeNull();
    covers.learn({ releases: [{ mbid: MBID, title: 'Evil Empire', artistName: 'Rage Against the Machine' }] });
    expect(await covers.find(MBID)).toBe('right');
    expect(await covers.find(MBID)).toBe('right');
    expect(asked).toEqual(['Rage Against the Machine Evil Empire']);
  });

  it('warms every cover on a page at once, a few at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 30)); // Cover Art Archive is slow
      inFlight--;
      return new Response(Buffer.from('caa cover'), { headers: { 'content-type': 'image/jpeg' } });
    });
    const cache = new ArtworkCache(tmpImageDir(), silentLog);
    const mbids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    cache.warmAlbums(mbids);
    await new Promise((r) => setTimeout(r, 300));
    expect(asked).toHaveLength(20);
    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);

    // The browser's own requests now come straight from the cache.
    const before = asked.length;
    for (const mbid of mbids) expect(await cache.album(mbid)).not.toBeNull();
    expect(asked).toHaveLength(before);
  });
});
