import type { ActivitySnapshot, AlbumReleases } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { downloads, settings } from '../src/db/schema.js';
import { WORLD, startFakeCatalog } from './fake-catalog.js';
import { PROWLARR_KEY, prowlarrRelease, startFakeProwlarr } from './fake-prowlarr.js';
import { SABNZBD_KEY, startFakeSabnzbd } from './fake-sabnzbd.js';
import { tmpImageDir } from './helpers.js';

const GEOGADDI = WORLD[0]!.albums[1]!.mbid;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

async function setup({ connect = true } = {}) {
  const [prowlarr, sab, catalog] = await Promise.all([startFakeProwlarr(), startFakeSabnzbd(), startFakeCatalog()]);
  const db = openDatabase(':memory:');
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    upstreamTimeoutMs: 2000,
    activity: { autoStart: false, historyEveryMs: 0 },
    musicbrainz: { url: catalog.musicbrainzUrl, minTimeMs: 0 },
  });
  cleanup.push(() => app.close(), () => prowlarr.close(), () => sab.close(), () => catalog.close());
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { username: 'sam', password: randomBytes(12).toString('base64url') },
  });
  const cookie = `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')?.value}`;
  const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload: object = {}) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(method === 'GET' ? {} : { payload }) });
  const connectSab = (over: object = {}) =>
    call('PUT', '/settings/sabnzbd', { url: sab.url, apiKey: SABNZBD_KEY, category: 'music', ...over });
  prowlarr.state.results = () => [
    prowlarrRelease('Boards of Canada - Geogaddi (2002) FLAC'),
    prowlarrRelease('Boards of Canada - Geogaddi (2002) MP3', { protocol: 'torrent' }),
  ];
  if (connect) {
    await call('PUT', '/settings/prowlarr', { url: prowlarr.url, apiKey: PROWLARR_KEY });
    await connectSab();
  }
  const find = async () => (await call('GET', `/albums/${GEOGADDI}/releases`)).json<AlbumReleases>();
  const download = (releaseId: string) => call('POST', `/albums/${GEOGADDI}/download`, { releaseId });
  const activity = async () => {
    await app.activity.refresh();
    return (await call('GET', '/activity')).json<ActivitySnapshot>();
  };
  /** Finds the album's releases and downloads the Usenet one. */
  const start = async () => {
    const release = (await find()).releases.find((r) => r.protocol === 'usenet')!;
    return download(release.id);
  };
  const connectLidarr = () =>
    call('POST', '/setup/lidarr', {
      url: catalog.lidarrUrl,
      apiKey: catalog.apiKey,
      qualityProfileId: 1,
      metadataProfileId: 1,
      rootFolderPath: '/music',
      addMonitored: false,
      searchOnAdd: false,
      addTag: 'offbeat-test',
    });
  return { app, db, call, connectSab, connectLidarr, find, download, start, activity, prowlarr, sab, catalog };
}

const message = (res: { json: <T>() => T }) => res.json<{ message: string }>().message;

describe('SABnzbd connection', () => {
  it('is checked, stored encrypted, and never shows the key or puts it in an address', async () => {
    const { db, call, connectSab, sab } = await setup({ connect: false });
    const saved = await connectSab({ category: 'Music' });
    expect(saved.json()).toEqual({ configured: true, url: sab.url, keyEnding: 'bkey', category: 'music' });
    expect((await call('GET', '/settings/sabnzbd')).body).not.toContain(SABNZBD_KEY);
    const row = db.select().from(settings).all().find((r) => r.key === 'sabnzbd')!;
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain(SABNZBD_KEY);
    expect(sab.state.addresses.join()).not.toContain(SABNZBD_KEY);
  });

  it('refuses a wrong key, an unknown category, and reusing the key at another address', async () => {
    const { call, connectSab, sab } = await setup({ connect: false });
    const wrong = await connectSab({ apiKey: 'nope' });
    expect(wrong.statusCode).toBe(422);
    expect(message(wrong)).toContain('rejected the API key');
    expect(message(await connectSab({ category: 'tunes' }))).toContain('It has: movies, music.');
    expect((await call('GET', '/settings/sabnzbd')).json()).toMatchObject({ configured: false });
    await connectSab();
    const other = await startFakeSabnzbd();
    cleanup.push(() => other.close());
    expect((await connectSab({ url: other.url, apiKey: undefined })).statusCode).toBe(422);
    expect(other.state.addresses).toEqual([]);
    expect((await connectSab({ url: `${sab.url}/`, apiKey: undefined })).statusCode).toBe(200);
  });
});

describe('downloading a release', () => {
  it('fetches the NZB through Prowlarr, sends it to SABnzbd, and follows it to the end', async () => {
    const { db, start, activity, sab, prowlarr } = await setup();
    expect((await start()).statusCode).toBe(202);
    expect(prowlarr.state.downloads).toEqual(['Boards of Canada - Geogaddi (2002) FLAC']);
    const job = sab.state.jobs[0]!;
    expect(job).toMatchObject({ name: 'Boards of Canada - Geogaddi (2002) FLAC', category: 'music' });
    expect(job.nzb).toContain('<nzb');

    // SABnzbd says Downloading for everything in a running queue; at zero it is still waiting.
    expect((await activity()).inProgress[0]).toMatchObject({ state: 'queued', albumMbid: GEOGADDI, source: 'requested by sam' });
    Object.assign(job, { mbleft: 100, timeleft: '0:03:10' });
    expect((await activity()).inProgress[0]).toMatchObject({ state: 'downloading', progress: 0.75, detail: '75%, about 3 min left' });
    Object.assign(job, { finished: true, status: 'Extracting' });
    expect((await activity()).inProgress[0]).toMatchObject({ state: 'processing', canCancel: false });
    Object.assign(job, { status: 'Completed', storage: '/downloads/geogaddi' });
    const done = await activity();
    expect(done.inProgress).toEqual([]);
    expect(done.completed[0]).toMatchObject({ outcome: 'downloaded', albumTitle: 'Geogaddi' });
    expect(db.select().from(downloads).get()).toMatchObject({ status: 'completed', path: '/downloads/geogaddi' });
  });

  it('needs SABnzbd, a recent search, and a Usenet release', async () => {
    const { call, find, download, start } = await setup();
    expect((await download('A'.repeat(22))).statusCode).toBe(409);
    const { releases, canDownload } = await find();
    expect(canDownload).toBe(true);
    expect((await download(releases.find((r) => r.protocol === 'torrent')!.id)).statusCode).toBe(422);
    await call('DELETE', '/settings/sabnzbd');
    expect((await find()).canDownload).toBe(false);
    expect(message(await start())).toContain('Connect SABnzbd');
  });

  it('starts one download per album, even when asked twice at once', async () => {
    const { find, download, sab } = await setup();
    const id = (await find()).releases.find((r) => r.protocol === 'usenet')!.id;
    const answers = await Promise.all([download(id), download(id)]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([202, 409]);
    expect((await download(id)).statusCode).toBe(409);
    expect(sab.state.jobs).toHaveLength(1);
  });

  it("passes on the indexer's reason, without an address or key, and records nothing", async () => {
    const { db, start, prowlarr, sab } = await setup();
    prowlarr.state.nzb = '<?xml version="1.0"?><error code="429" description="Daily limit reached"/>';
    const limited = await start();
    expect(limited.statusCode).toBe(422);
    expect(message(limited)).toBe('The indexer refused this download: Daily limit reached');
    prowlarr.state.nzb = '<html>Sign in</html>';
    const page = await start();
    expect(message(page)).toContain('did not send an NZB file');
    expect(page.body).not.toMatch(/apikey|http/i);
    sab.state.refuse = true;
    prowlarr.state.nzb = '<nzb></nzb>';
    expect(message(await start())).toContain('did not take this download');
    expect(db.select().from(downloads).all()).toEqual([]);
  });

  it('shows a failure until it is dismissed or another release is tried', async () => {
    const { call, start, activity, sab } = await setup();
    const fail = () => Object.assign(sab.state.jobs.at(-1)!, { finished: true, status: 'Failed', fail_message: 'Aborted, cannot be completed' });
    await start();
    fail();
    const [failed] = (await activity()).attention;
    expect(failed).toMatchObject({ state: 'failed', canRetry: false });
    expect(failed!.reason).toContain('Aborted, cannot be completed. Choose another release');
    await start();
    expect((await activity()).attention).toEqual([]);
    fail();
    const again = (await activity()).attention[0]!;
    expect((await call('DELETE', `/activity/${again.id}`)).statusCode).toBe(202);
    expect((await activity()).attention).toEqual([]);
  });

  it('cancels in SABnzbd, and stops following a job someone removed there', async () => {
    const { call, start, activity, sab } = await setup();
    await start();
    const { id } = (await activity()).inProgress[0]!;
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(202);
    expect(sab.state.jobs).toEqual([]);
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(404);

    await start();
    await activity();
    sab.state.jobs = [];
    expect((await activity()).inProgress).toHaveLength(1); // once can be a job between the queue and the history
    await activity();
    expect((await activity()).inProgress).toEqual([]);
  });

  it('says so when SABnzbd is down, and picks up again after', async () => {
    const { start, activity, sab } = await setup();
    await start();
    sab.state.down = true;
    for (let i = 0; i < 4; i++) await activity();
    const down = await activity();
    expect(down.error).toContain('SABnzbd returned an error');
    expect(down.inProgress).toHaveLength(1);
    sab.state.down = false;
    expect((await activity()).error).toBeNull();
  });
});

describe('with Lidarr watching the same category', () => {
  it('lists a download once, credits who asked, and hands it over when Lidarr imports it', async () => {
    const { db, start, activity, connectLidarr, sab, catalog } = await setup();
    await connectLidarr();
    await start();
    const { id: jobId } = sab.state.jobs[0]!;
    const album = { title: 'Geogaddi', foreignAlbumId: GEOGADDI };
    const artist = { artistName: 'Boards of Canada', foreignArtistId: WORLD[0]!.mbid };
    catalog.queue.push({ id: 7, downloadId: jobId, status: 'downloading', size: 10, sizeleft: 5, title: 'x', album, artist });
    const during = (await activity()).inProgress;
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ id: 'queue:7', source: 'requested by sam' });

    // Lidarr imports it and clears it out of SABnzbd.
    catalog.queue.length = 0;
    sab.state.jobs = [];
    catalog.history.push({ id: 9, eventType: 'downloadImported', date: new Date().toISOString(), downloadId: jobId, album, artist });
    const after = await activity();
    expect(after.inProgress).toEqual([]);
    expect(after.completed).toHaveLength(1);
    expect(after.completed[0]).toMatchObject({ outcome: 'imported', source: 'requested by sam' });
    expect(db.select().from(downloads).get()!.status).toBe('imported');
  });
});
