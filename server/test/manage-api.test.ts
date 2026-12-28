import type { CreatedUser, RemovalPreview, RenamePlan } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { downloads, musicArtists } from '../src/db/schema.js';
import { flac, put } from './audio-files.js';
import { DRUBLIC, FakeMetadata, NOFX, WALL } from './fake-metadata.js';
import { tmpImageDir } from './helpers.js';
import { TITLES, tagsFor } from './manage-helpers.js';
import { tempFolder, tree } from './music-helpers.js';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** The whole app over a scanned library that holds one album. */
async function setup() {
  const base = tempFolder();
  const music = path.join(base, 'music');
  const finished = path.join(base, 'finished');
  for (const folder of [music, finished]) mkdirSync(folder);
  TITLES.forEach((_, i) => put(path.join(music, 'NOFX', 'Drublic', `${i + 1}.flac`), flac(tagsFor(i), { fill: i })));
  const db = openDatabase(':memory:');
  const app = await buildApp({
    config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
    db,
    secretKey: randomBytes(32),
    imageCacheDir: tmpImageDir(),
    webRoot: null,
    logger: false,
    activity: { autoStart: false },
    discovery: { schedule: null },
    files: { scanEveryMs: null },
    metadata: { autoStart: false },
    musicbrainz: { url: 'http://127.0.0.1:9', minTimeMs: 0 },
    music: { library: new FakeMetadata(db, [DRUBLIC, WALL]) },
  });
  cleanup.push(async () => {
    await app.close();
    db.$client.close();
  });
  const pw = () => randomBytes(12).toString('base64url');
  const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')!.value}`;
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/v1/setup/admin', payload: { username: 'boss', password: pw() } }));
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, cookie = admin) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(method === 'GET' ? {} : { payload: payload ?? {} }) });
  const member = async (permissions: string[]) => {
    const { temporaryPassword } = (await call('POST', '/users', { username: 'robin', role: 'user', permissions })).json<CreatedUser>();
    const cookie = cookieOf(await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'robin', password: temporaryPassword } }));
    await call('PUT', '/account/password', { currentPassword: temporaryPassword, newPassword: pw() }, cookie);
    return cookie;
  };
  await app.fileStore.folders.add(music);
  await app.fileStore.scan();
  const download = (status: (typeof downloads.$inferSelect)['status'], more: object = {}) =>
    db
      .insert(downloads)
      .values({ jobId: `job-${status}`, albumMbid: DRUBLIC.mbid, albumTitle: DRUBLIC.title, artistMbid: NOFX.mbid, artistName: NOFX.name, releaseTitle: 'NOFX-Punk', indexer: 'i', quality: 'lossless', status, ...more })
      .returning()
      .get();
  return { app, db, base, music, finished, call, member, download };
}

describe('removing', () => {
  it('says what will happen, then removes the artist and its files', async () => {
    const { call, db, music, download, app } = await setup();
    download('failed');
    const blocked = download('blocked');
    const preview = (await call('GET', `/manage/artists/${NOFX.mbid}/removal`)).json<RemovalPreview>();
    expect(preview).toEqual({ title: 'NOFX', files: 3, bytes: expect.any(Number), downloads: 0, recycleFolders: [path.join(music, '.offbeat-recycle')] });
    expect((await call('GET', `/manage/albums/${DRUBLIC.mbid}/removal`)).json()).toMatchObject({ title: 'Punk in Drublic', files: 3 });
    const res = await call('POST', `/manage/artists/${NOFX.mbid}/remove`, { withFiles: true });
    expect([res.statusCode, res.json()]).toEqual([200, { files: 3 }]);
    expect(db.select().from(musicArtists).all()).toEqual([]);
    expect(tree(music).every((f) => f.startsWith('.offbeat-recycle/'))).toBe(true);
    expect(app.downloads.get(blocked.id)!.status).toBe('dismissed');
    expect((await call('POST', `/manage/artists/${NOFX.mbid}/remove`, { withFiles: true })).statusCode).toBe(404);
  });

  it('removes nothing while a download is being imported, or cannot be stopped', async () => {
    const { call, db, music, download } = await setup();
    const row = download('completed');
    const before = tree(music);
    const remove = () => call('POST', `/manage/albums/${DRUBLIC.mbid}/remove`, { withFiles: true });
    expect((await remove()).statusCode).toBe(409);
    db.update(downloads).set({ status: 'active' }).run();
    // Nothing is connected that could stop it.
    expect((await remove()).statusCode).toBe(409);
    expect(tree(music)).toEqual(before);
    expect(db.select().from(downloads).get()).toMatchObject({ id: row.id, status: 'active' });
  });

  it('takes single files out', async () => {
    const { call, app, music } = await setup();
    expect((await call('POST', '/manage/files/remove', { ids: [1, 1] })).statusCode).toBe(204);
    expect(tree(music).filter((f) => f.startsWith('NOFX'))).toEqual(['NOFX/Drublic/2.flac', 'NOFX/Drublic/3.flac']);
    expect(app.library.album(DRUBLIC.mbid)).toMatchObject({ files: 2, total: 3 });
  });

  it('needs the delete permission, and an explicit choice about the files', async () => {
    const { call, member, music } = await setup();
    const cookie = await member(['stream', 'add-artists']);
    for (const [method, url] of [
      ['GET', `/manage/artists/${NOFX.mbid}/removal`],
      ['POST', `/manage/artists/${NOFX.mbid}/remove`],
      ['POST', `/manage/albums/${DRUBLIC.mbid}/remove`],
      ['POST', '/manage/files/remove'],
    ] as const) {
      expect((await call(method, url, { withFiles: true, ids: [1] }, cookie)).statusCode, url).toBe(403);
    }
    expect((await call('POST', `/manage/artists/${NOFX.mbid}/remove`)).statusCode).toBe(400);
    expect(tree(music)).toHaveLength(3);
  });
});

describe('renaming', () => {
  it('previews, renames, and wants a new preview after a change', async () => {
    const { call, member, music } = await setup();
    const url = `/manage/artists/${NOFX.mbid}/rename`;
    const plan = (await call('GET', url)).json<RenamePlan>();
    expect(plan.files[0]).toMatchObject({ from: 'NOFX/Drublic/1.flac', to: 'NOFX/Punk in Drublic (1994)/01 - Linoleum.flac', problem: null });
    expect((await call('POST', url, { token: plan.token }, await member(['stream', 'delete']))).statusCode).toBe(403);
    expect((await call('POST', url, { token: plan.token })).json()).toEqual({ renamed: 3 });
    expect(tree(music)[0]).toBe('NOFX/Punk in Drublic (1994)/01 - Linoleum.flac');
    const again = await call('POST', url, { token: plan.token });
    expect([again.statusCode, again.json().message]).toEqual([422, expect.stringContaining('changed since this preview')]);
  });
});
