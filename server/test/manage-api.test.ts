import type { AlbumEditionView, AlbumFile, ArtistFolderView, CreatedUser, FileJobView, ImportAlbum, ImportFolders, ImportLook, MovePlan, RecycleView, RemovalPreview, RenamePlan, TagPlan } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { downloads, musicAlbums, musicArtists, musicFiles } from '../src/db/schema.js';
import { saveClients } from '../src/downloads/clients.js';
import { MusicBrainzError } from '../src/integrations/musicbrainz/client.js';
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

  it('takes what was removed off the list of albums to search', async () => {
    const { call, app, db } = await setup();
    const { id } = db.select().from(musicAlbums).get()!;
    for (const url of [`/manage/albums/${DRUBLIC.mbid}/remove`, `/manage/artists/${NOFX.mbid}/remove`]) {
      app.acquisition.searchInTurn([id, id + 1000]);
      expect((await call('POST', url, { withFiles: false })).statusCode).toBe(200);
      expect(app.acquisition.waiting()).toEqual([id + 1000]);
    }
  });

  it('takes single files out', async () => {
    const { call, app, db, music } = await setup();
    const { id } = db.select().from(musicFiles).all().find((f) => f.path.endsWith('1.flac'))!;
    expect((await call('POST', '/manage/files/remove', { ids: [id, id] })).statusCode).toBe(204);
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

describe('sorting files by hand', () => {
  it('imports a blocked download file by file, and closes it', async () => {
    const { call, app, db, finished, download } = await setup();
    const folder = path.join(finished, 'NOFX-Punk');
    put(path.join(folder, 'a.flac'), flac(tagsFor(1), { fill: 30 }));
    const { id } = download('blocked', { path: folder, error: '2 of the 3 tracks are missing' });
    const source = { downloadId: id };
    const look = (await call('POST', '/manage/import/look', source)).json<ImportLook>();
    expect(look).toMatchObject({ moves: true, download: { id, error: '2 of the 3 tracks are missing' }, groups: [{ albumMbid: DRUBLIC.mbid }] });
    const [file] = look.groups[0]!.files;
    const album = (await call('POST', '/manage/import/match', { source, albumMbid: DRUBLIC.mbid, paths: [file!.path] })).json<ImportAlbum>();
    expect(album.matches).toEqual([{ path: file!.path, medium: 1, position: 2 }]);
    const res = await call('POST', '/manage/import', { source, files: [{ path: file!.path, size: file!.size, modifiedAt: file!.modifiedAt, albumMbid: album.mbid, releaseMbid: album.releaseMbid, track: { medium: 1, position: 2 } }] });
    expect([res.statusCode, res.json()]).toEqual([200, { files: 1, upgraded: true }]);
    expect(app.downloads.get(id)!.status).toBe('imported');
    expect(db.select().from(downloads).all()).toHaveLength(1);
    expect((await call('POST', '/manage/import/look', source)).statusCode).toBe(422);
  });

  it('lists only music folders and finished downloads, and only for admins', async () => {
    const { call, member, app, base, music, finished } = await setup();
    saveClients(app.settings, [{ kind: 'sabnzbd', id: 'sabnzbd', name: 'SABnzbd', url: 'http://127.0.0.1:9', apiKey: 'x', category: 'music', priority: 1, enabled: true, pathMap: { remote: '/complete', local: finished } }]);
    const start = (await call('GET', '/manage/import/folders')).json<ImportFolders>();
    expect(start.places).toEqual([{ path: music, kind: 'library' }, { path: finished, kind: 'downloads' }]);
    expect((await call('GET', `/manage/import/folders?path=${encodeURIComponent(base)}`)).statusCode).toBe(422);
    const cookie = await member(['stream', 'delete', 'add-artists', 'add-albums']);
    expect((await call('GET', '/manage/import/folders', undefined, cookie)).statusCode).toBe(403);
    expect((await call('POST', '/manage/import/look', { path: music }, cookie)).statusCode).toBe(403);
  });

  it('cleans up nothing but the chosen files when the download has no folder of its own', async () => {
    const { call, app, finished, download } = await setup();
    put(path.join(finished, 'a.flac'), flac(tagsFor(1), { fill: 30 }));
    put(path.join(finished, 'other.nfo'), 'about another download');
    const source = { downloadId: download('blocked', { path: finished }).id };
    const file = (await call('POST', '/manage/import/look', source)).json<ImportLook>().groups[0]!.files[0]!;
    const { releaseMbid } = app.library.album(DRUBLIC.mbid)!;
    const choice = { path: file.path, size: file.size, modifiedAt: file.modifiedAt, albumMbid: DRUBLIC.mbid, releaseMbid, track: { medium: 1, position: 2 } };
    expect((await call('POST', '/manage/import', { source, files: [choice] })).statusCode).toBe(200);
    expect(tree(finished)).toEqual(['other.nfo']);
  });
});

describe('files and the recycle folder', () => {
  it('lists the files of an album by track', async () => {
    const { call } = await setup();
    const files = (await call('GET', `/manage/albums/${DRUBLIC.mbid}/files`)).json<AlbumFile[]>();
    expect(files.map((f) => [f.track, f.title, f.path, f.quality])).toEqual(TITLES.map((title, i) => [String(i + 1), title, `NOFX/Drublic/${i + 1}.flac`, 'lossless']));
  });

  it('empties exactly what was shown, and nothing else', async () => {
    const { call, db, base, music, member } = await setup();
    // Someone else's files, right next to the recycle folder.
    const bin = path.join(base, 'bin');
    put(path.join(bin, 'keep.txt'), 'mine');
    expect((await call('PUT', '/settings/library', { options: { recycleFolder: bin } })).statusCode).toBe(200);
    const [one, two] = db.select().from(musicFiles).orderBy(musicFiles.path).all();
    await call('POST', '/manage/files/remove', { ids: [one!.id] });
    const seen = (await call('GET', '/manage/recycle')).json<RecycleView>();
    expect(seen).toMatchObject({ files: 1, bytes: one!.size });
    await call('POST', '/manage/files/remove', { ids: [two!.id] });
    expect((await call('POST', '/manage/recycle/empty', seen)).statusCode).toBe(409);
    expect(tree(bin)).toHaveLength(3);
    const again = (await call('GET', '/manage/recycle')).json<RecycleView>();
    expect((await call('POST', '/manage/recycle/empty', again, await member(['stream', 'delete']))).statusCode).toBe(403);
    expect((await call('POST', '/manage/recycle/empty', again)).json()).toMatchObject({ files: 0, bytes: 0 });
    expect(tree(bin)).toEqual(['keep.txt']);
    expect(tree(music)).toEqual(['NOFX/Drublic/3.flac']);
  });

  it('does not follow a link where the recycle folder should be', async () => {
    const { call, base, music } = await setup();
    put(path.join(base, 'other', 'a.txt'), 'mine');
    symlinkSync(path.join(base, 'other'), path.join(music, '.offbeat-recycle'), 'junction');
    expect((await call('GET', '/manage/recycle')).json()).toMatchObject({ files: 0 });
    expect((await call('POST', '/manage/recycle/empty', { files: 0, bytes: 0 })).statusCode).toBe(200);
    expect(tree(path.join(base, 'other'))).toEqual(['a.txt']);
  });
});

describe('editing', () => {
  it('chooses another edition and keeps every file on its track', async () => {
    const { call, app, music } = await setup();
    const before = tree(music);
    const deluxe = DRUBLIC.releases[1]!.mbid;
    expect((await call('PUT', `/manage/albums/${DRUBLIC.mbid}/edition`, { releaseMbid: deluxe })).statusCode).toBe(204);
    expect(app.library.album(DRUBLIC.mbid)).toMatchObject({ files: 3, total: 5 });
    expect((await call('GET', `/manage/albums/${DRUBLIC.mbid}/files`)).json<AlbumFile[]>().map((f) => f.track)).toEqual(['1', '2', '3']);
    expect((await call('PUT', `/manage/albums/${DRUBLIC.mbid}/edition`, { releaseMbid: WALL.mbid })).statusCode).toBe(404);
    expect(tree(music)).toEqual(before);
  });

  it('lists editions, the one in use first', async () => {
    const { call, app } = await setup();
    const [usual, deluxe] = DRUBLIC.releases.map((r) => r.mbid) as [string, string];
    app.musicbrainz.editions = async () => [
      { id: deluxe, status: 'Official', date: '1994', media: [{ format: 'CD', trackCount: 3 }, { format: 'CD', trackCount: 2 }] },
      { id: usual, status: 'Promotion', date: null, media: [{ format: null, trackCount: 3 }] },
    ];
    expect((await call('GET', `/manage/albums/${DRUBLIC.mbid}/editions`)).json<AlbumEditionView[]>()).toEqual([
      { releaseMbid: usual, status: 'Promotion', date: null, format: 'Unknown', tracks: 3, current: true },
      { releaseMbid: deluxe, status: 'Official', date: '1994', format: '2 x CD', tracks: 5, current: false },
    ]);
    app.musicbrainz.editions = async () => {
      throw new MusicBrainzError('MusicBrainz is busy. Try again shortly.');
    };
    expect((await call('GET', `/manage/albums/${DRUBLIC.mbid}/editions`)).statusCode).toBe(503);
  });

  it('chooses the music folder new albums go to, moving nothing', async () => {
    const { call, app, base, music, finished } = await setup();
    const more = path.join(base, 'more');
    mkdirSync(more);
    const { id } = await app.fileStore.folders.add(more);
    const url = `/manage/artists/${NOFX.mbid}/folder`;
    const view = (await call('GET', url)).json<ArtistFolderView>();
    expect(view).toMatchObject({ folders: [{ path: music, files: 3 }, { path: more, files: 0 }], current: null });
    expect((await call('PUT', url, { rootFolderId: id })).json()).toMatchObject({ current: id });
    expect(tree(music)).toHaveLength(3);
    put(path.join(finished, 'x', '1.flac'), flac({ title: 'Linoleum', artist: 'NOFX', album: 'Punk in Drublic', track: 1 }, { fill: 80 }));
    expect(await app.fileStore.importDownload({ path: path.join(finished, 'x'), title: 'x', albumMbid: DRUBLIC.mbid, quality: 'lossless', force: true })).toMatchObject({ status: 'imported' });
    expect(tree(more)).toEqual(['NOFX/Punk in Drublic (1994)/01 - Linoleum.flac']);
    expect((await call('PUT', url, { rootFolderId: 999 })).statusCode).toBe(422);
  });
});

it('moves an artist to another music folder in the background', async () => {
  const { app, call, base, music } = await setup();
  const other = path.join(base, 'other');
  mkdirSync(other);
  const { id } = await app.fileStore.folders.add(other);
  const url = `/manage/artists/${NOFX.mbid}/move`;
  expect((await call('GET', '/manage/job')).json()).toEqual({ job: null });
  expect((await call('GET', `${url}?to=99`)).statusCode).toBe(422);
  expect((await call('GET', url)).statusCode).toBe(400);
  const plan = (await call('GET', `${url}?to=${id}`)).json<MovePlan>();
  expect(plan).toMatchObject({ to: other, files: 3, problem: null });

  const finished = async (token: string) => {
    const res = await call('POST', url, { rootFolderId: id, token });
    expect([res.statusCode, res.json<FileJobView>().job]).toEqual([200, expect.objectContaining({ kind: 'move', mbid: NOFX.mbid, state: 'running' })]);
    expect((await call('POST', url, { rootFolderId: id, token })).statusCode).toBe(422);
    await app.fileStore.jobs.finished();
    return (await call('GET', '/manage/job')).json<FileJobView>().job!;
  };
  expect(await finished('0'.repeat(64))).toMatchObject({ state: 'failed', error: expect.stringContaining('changed since this preview') });
  expect(tree(other)).toEqual([]);
  expect(await finished(plan.token)).toMatchObject({ state: 'done', done: 3, total: 3, leftOut: 0, error: null });
  expect(tree(music)).toEqual([]);
  expect(tree(other)).toHaveLength(3);
});

it('previews tags and writes them in the background, for an album or a whole artist, only for admins', async () => {
  const { call, app, db, member } = await setup();
  const at = `/manage/albums/${DRUBLIC.mbid}/tags`;
  const plan = (await call('GET', `${at}?clear=true`)).json<TagPlan>();
  expect(plan).toMatchObject({ clear: true, cover: false, unchanged: 0 });
  expect(plan.files.map((file) => file.path)).toEqual([1, 2, 3].map((n) => `NOFX/Drublic/${n}.flac`));
  expect((await call('GET', `${at}?clear=maybe`)).statusCode).toBe(400);
  expect((await call('POST', at, { token: plan.token })).statusCode).toBe(400);
  const choices = { cover: false, clear: false };
  // Other choices than the ones previewed.
  expect((await call('POST', at, { token: plan.token, ...choices })).json<FileJobView>().job).toMatchObject({ kind: 'tags', mbid: DRUBLIC.mbid });
  await app.fileStore.jobs.finished();
  expect((await call('GET', '/manage/job')).json<FileJobView>().job).toMatchObject({ state: 'failed', done: 0, error: expect.stringContaining('changed since this preview') });

  const whole = `/manage/artists/${NOFX.mbid}/tags`;
  const { token } = (await call('GET', whole)).json<TagPlan>();
  expect((await call('POST', whole, { token, ...choices })).statusCode).toBe(200);
  await app.fileStore.jobs.finished();
  expect((await call('GET', '/manage/job')).json<FileJobView>().job).toMatchObject({ kind: 'tags', mbid: NOFX.mbid, state: 'done', done: 3, total: 3, left: [] });
  expect(db.select().from(musicFiles).all().every((file) => file.tags.includes(DRUBLIC.mbid))).toBe(true);
  expect((await call('GET', whole)).json<TagPlan>()).toMatchObject({ files: [], unchanged: 3 });
  const cookie = await member(['stream', 'add-artists']);
  expect((await call('GET', whole, undefined, cookie)).statusCode).toBe(403);
});
