import type { AlbumReleases, ProwlarrSaved } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { settings } from '../src/db/schema.js';
import { WORLD, startFakeCatalog } from './fake-catalog.js';
import { PROWLARR_KEY, prowlarrRelease, startFakeProwlarr } from './fake-prowlarr.js';
import { tmpImageDir } from './helpers.js';

const GEOGADDI = WORLD[0]!.albums[1]!.mbid;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

async function setup() {
  const [prowlarr, catalog] = await Promise.all([startFakeProwlarr(), startFakeCatalog()]);
  const db = openDatabase(':memory:');
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    upstreamTimeoutMs: 2000,
    activity: { autoStart: false },
    indexers: { tickMs: null, minTimeMs: 0 },
    musicbrainz: { url: catalog.musicbrainzUrl, minTimeMs: 0 },
  });
  cleanup.push(() => app.close(), () => prowlarr.close(), () => catalog.close());
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { username: 'sam', password: randomBytes(12).toString('base64url') },
  });
  const cookie = `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')?.value}`;
  const call = (method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  const connect = () => call('PUT', '/settings/prowlarr', { url: prowlarr.url, apiKey: PROWLARR_KEY });
  return { db, call, connect, prowlarr, fake: prowlarr.state };
}

describe('Prowlarr connection', () => {
  it('is checked, stored encrypted, and lists the enabled indexers without showing the key', async () => {
    const { db, connect, prowlarr } = await setup();
    const saved = await connect();
    expect(saved.json<ProwlarrSaved>()).toEqual({
      settings: { configured: true, url: prowlarr.url, keyEnding: 'wxyz' },
      indexers: ['Alpha', 'Zed'],
    });
    expect(saved.body).not.toContain(PROWLARR_KEY);
    const row = db.select().from(settings).all().find((r) => r.key === 'prowlarr')!;
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain(PROWLARR_KEY);
  });

  it('refuses a wrong key with a readable 422 and saves nothing', async () => {
    const { call, prowlarr } = await setup();
    const res = await call('PUT', '/settings/prowlarr', { url: prowlarr.url, apiKey: 'nope' });
    expect(res.statusCode).toBe(422);
    expect(res.json<{ message: string }>().message).toContain('rejected the API key');
    expect((await call('GET', '/settings/prowlarr')).json()).toMatchObject({ configured: false });
  });

  it('keeps the saved key for the same address, and never sends it to a different one', async () => {
    const { call, connect, prowlarr } = await setup();
    await connect();
    expect((await call('PUT', '/settings/prowlarr', { url: `${prowlarr.url}/` })).statusCode).toBe(200);
    const other = await startFakeProwlarr();
    cleanup.push(() => other.close());
    expect((await call('PUT', '/settings/prowlarr', { url: other.url })).statusCode).toBe(422);
    expect(other.state.keys).toEqual([]);
  });
});

describe('releases for an album', () => {
  it('asks for Prowlarr first when it is not connected', async () => {
    const { call } = await setup();
    expect((await call('GET', `/albums/${GEOGADDI}/releases`)).statusCode).toBe(409);
  });

  it('stops searching at a sure match, puts it first, and never leaks an address or key', async () => {
    const { call, connect, fake } = await setup();
    await connect();
    fake.results = () => [
      prowlarrRelease('Boards of Canada - Tomorrows Harvest FLAC'),
      prowlarrRelease('Boards_of_Canada-Geogaddi-CD-FLAC-2002-GRP'),
    ];
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    const { queries, releases } = res.json<AlbumReleases>();
    expect(queries).toEqual(['boards of canada geogaddi']);
    expect(fake.queries).toEqual(queries);
    expect(releases.map((r) => [r.accepted, r.quality])).toEqual([[true, 'lossless'], [false, 'lossless']]);
    expect(res.body).not.toMatch(/SECRET|apikey|http/i);
    expect(res.body).not.toContain(PROWLARR_KEY);
  });

  it('says so when Prowlarr fails, instead of reporting nothing found', async () => {
    const { call, connect, fake } = await setup();
    await connect();
    fake.results = () => 500;
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    expect(res.statusCode).toBe(422);
    expect(res.json<{ message: string }>().message).toContain('Prowlarr returned an error');
  });
});
