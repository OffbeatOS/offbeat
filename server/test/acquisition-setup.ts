import type { ActivitySnapshot, AlbumReleases } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { ActivityOptions } from '../src/activity/activity.js';
import { type AppOptions, buildApp } from '../src/app.js';
import { type Db, openDatabase } from '../src/db/index.js';
import { WORLD as FAKE_WORLD, startFakeCatalog } from './fake-catalog.js';
import { fakeMusic } from './fake-music.js';
import { PROWLARR_KEY, prowlarrRelease, startFakeProwlarr } from './fake-prowlarr.js';
import { type FakeJob, SABNZBD_KEY, startFakeSabnzbd } from './fake-sabnzbd.js';
import { tmpImageDir } from './helpers.js';

export const BOC: { mbid: string; name: string; albums: { mbid: string; title: string }[] } = FAKE_WORLD[0]!;
export const GEOGADDI = BOC.albums[1]!.mbid;

/** A release of a believable size for the short albums of the fake world. */
export const offer = (title: string, over: object = {}) => prowlarrRelease(title, { size: 60 * 1024 * 1024, ...over });

/** The app with fake Prowlarr, SABnzbd, and MusicBrainz, and stand-ins for metadata and the disk. */
export async function acquisitionApp(
  cleanup: (() => Promise<unknown>)[],
  { connect = true, activity = {}, ...options }: { connect?: boolean; activity?: ActivityOptions } & Partial<AppOptions> = {},
) {
  const [prowlarr, sab, catalog] = await Promise.all([startFakeProwlarr(), startFakeSabnzbd(), startFakeCatalog()]);
  const db: Db = options.db ?? openDatabase(':memory:');
  const fake = fakeMusic(() => db);
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    upstreamTimeoutMs: 2000,
    activity: { autoStart: false, ...activity },
    acquisition: { tickMs: null, gapMs: 0 },
    indexers: { tickMs: null, minTimeMs: 0 },
    importer: { retryMs: 0 },
    discovery: { schedule: null },
    notifications: { releaseCheckMs: null },
    musicbrainz: { url: catalog.musicbrainzUrl, minTimeMs: 0 },
    music: fake.music,
    ...options,
  });
  cleanup.push(async () => {
    await app.close();
    await Promise.all([prowlarr.close(), sab.close(), catalog.close()]);
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/setup/admin',
    payload: { username: 'sam', password: randomBytes(12).toString('base64url') },
  });
  const cookie = `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')?.value}`;
  const call = (method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE', url: string, payload: object = {}) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(method === 'GET' ? {} : { payload }) });
  const sabnzbd = (over: object = {}) => ({
    kind: 'sabnzbd', name: 'SABnzbd', url: sab.url, apiKey: SABNZBD_KEY, category: 'music', priority: 1, enabled: true, pathMap: null, ...over,
  });
  const connectSab = (over: object = {}) => call('POST', '/settings/download-clients', sabnzbd(over));
  const connectProwlarr = () => call('PUT', '/settings/prowlarr', { url: prowlarr.url, apiKey: PROWLARR_KEY });
  prowlarr.state.results = () => [
    offer('Boards of Canada - Geogaddi (2002) FLAC'),
    offer('Boards of Canada - Geogaddi (2002) MP3', { protocol: 'torrent' }),
  ];
  if (connect) {
    await connectProwlarr();
    await connectSab();
  }
  const find = async () => (await call('GET', `/albums/${GEOGADDI}/releases`)).json<AlbumReleases>();
  const download = (releaseId: string) => call('POST', `/albums/${GEOGADDI}/download`, { releaseId });
  /** One poll, with every import and search it set off, and what Activity then shows. */
  const poll = async (): Promise<ActivitySnapshot> => {
    // One already under way may have asked the download client before the test changed it.
    await (app.activity as unknown as { running: Promise<void> | null }).running;
    await app.activity.refresh();
    await app.importer.run();
    await app.acquisition.idle();
    await app.activity.refresh();
    return app.activity.current();
  };
  /** Finds the album's releases and downloads the Usenet one. */
  const start = async () => {
    const release = (await find()).releases.find((r) => r.protocol === 'usenet')!;
    return download(release.id);
  };
  const job = (): FakeJob => sab.state.jobs.at(-1)!;
  /** SABnzbd finished it, into a folder that exists. */
  const finish = (over: Partial<FakeJob> = {}) => Object.assign(job(), { finished: true, status: 'Completed', storage: tmpdir(), ...over });
  const fail = () => Object.assign(job(), { finished: true, status: 'Failed', fail_message: 'Aborted, cannot be completed' });
  return { app, db, cookie, call, sabnzbd, connectSab, connectProwlarr, find, download, start, poll, job, finish, fail, prowlarr, sab, catalog, fake: fake.state };
}
