import type { CreatedUser, LibrarySettingsView } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { flac, put } from './audio-files.js';
import { DRUBLIC, FakeMetadata } from './fake-metadata.js';
import { tmpImageDir } from './helpers.js';
import { tempFolder, tree } from './music-helpers.js';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function setup() {
  const base = tempFolder();
  const config = path.join(base, 'config');
  const music = path.join(base, 'music');
  const downloads = path.join(base, 'downloads');
  for (const folder of [config, music, downloads]) mkdirSync(folder);
  const db = openDatabase(path.join(config, 'offbeat.db'));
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
    music: { library: new FakeMetadata(db, [DRUBLIC]) },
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
  const member = async () => {
    const { temporaryPassword } = (await call('POST', '/users', { username: 'robin', role: 'user', permissions: ['stream'] })).json<CreatedUser>();
    const cookie = cookieOf(await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'robin', password: temporaryPassword } }));
    await call('PUT', '/account/password', { currentPassword: temporaryPassword, newPassword: pw() }, cookie);
    return cookie;
  };
  const save = async (body: object) => call('PUT', '/settings/library', body);
  return { app, base, config, music, downloads, call, member, save };
}

const DEFAULTS = {
  monitorArtists: true,
  monitorAlbums: 'all',
  searchOnAdd: true,
  searchAutomatically: true,
  qualities: ['lossless', 'lossless-hires', 'mp3-320', 'mp3-v0'],
  upgradeUntil: 'lossless',
  naming: '{artist}/{album} ({year})/{disc}{track:00} - {title}',
  recycleFolder: null,
};

describe('library settings', () => {
  it('starts with the defaults, and is set up once a folder is added, which scans it', async () => {
    const { app, music, call } = await setup();
    expect((await call('GET', '/setup/state')).json()).toEqual({ needsAdmin: false, libraryConfigured: false });
    const empty = (await call('GET', '/settings/library')).json<LibrarySettingsView>();
    expect(empty).toMatchObject({ options: DEFAULTS, rootFolders: [], downloadPath: null, scan: { state: 'never' }, namingExample: 'NOFX/Punk in Drublic (1994)/01 - Linoleum.flac' });
    expect((await call('POST', '/library/scan')).statusCode).toBe(409);

    put(path.join(music, 'a', '1.flac'), flac({ title: 'Linoleum', artist: 'NOFX', album: 'Punk in Drublic', track: 1 }));
    put(path.join(music, 'b', '1.flac'), flac({ title: 'Mystery', artist: 'Who', album: 'What' }));
    const added = await call('POST', '/settings/library/folders', { path: music });
    expect(added.statusCode).toBe(200);
    expect(added.json<LibrarySettingsView>()).toMatchObject({
      rootFolders: [{ path: music, readable: true, writable: true, problem: null, freeBytes: expect.any(Number) }],
    });
    await app.fileStore.scan();
    expect((await call('GET', '/setup/state')).json().libraryConfigured).toBe(true);
    expect((await call('GET', '/library/scan')).json()).toMatchObject({ state: 'done', matched: 1, unmatched: 1 });
    expect((await call('GET', '/library/unmatched')).json()).toEqual([{ id: expect.any(Number), path: path.join(music, 'b', '1.flac'), artist: 'Who', album: 'What', title: 'Mystery' }]);

    const again = await call('POST', '/library/scan');
    expect(again.json()).toMatchObject({ state: 'running' });
    await app.fileStore.scan();
  });

  it('says a scan is running before it answers', async () => {
    const { app, music, call } = await setup();
    let state = '';
    const view = app.fileStore.folders.view.bind(app.fileStore.folders);
    app.fileStore.folders.view = () => {
      state = app.fileStore.scanStatus().state;
      return view();
    };
    await call('POST', '/settings/library/folders', { path: music });
    expect(state).toBe('running');
    await app.fileStore.scan();
  });

  it('refuses folders with a reason, Offbeat\u2019s own included, and forgets one without touching it', async () => {
    const { app, base, config, music, call } = await setup();
    const add = async (folder: string) => {
      const res = await call('POST', '/settings/library/folders', { path: folder });
      return [res.statusCode, res.json().message];
    };
    expect(await add('')).toEqual([400, 'Enter the full path of the folder, as Offbeat sees it (for example /music).']);
    expect(await add(path.join(base, 'nope'))).toEqual([400, `${path.join(base, 'nope')}: Not found. Check that the folder is mounted.`]);
    expect(await add(config)).toEqual([400, expect.stringContaining('belongs to the system')]);
    expect(await add(base)).toEqual([400, expect.stringContaining('belongs to the system')]);
    put(path.join(music, '1.flac'), flac());
    expect((await add(music))[0]).toBe(200);
    expect(await add(music)).toEqual([400, `${music} is already a music folder.`]);
    await app.fileStore.scan();

    const { rootFolders } = (await call('GET', '/settings/library')).json<LibrarySettingsView>();
    expect((await call('DELETE', '/settings/library/folders/999')).statusCode).toBe(404);
    const gone = await call('DELETE', `/settings/library/folders/${rootFolders[0]!.id}`);
    expect(gone.json<LibrarySettingsView>().rootFolders).toEqual([]);
    expect(tree(music)).toEqual(['1.flac']);
  });

  it('shows a folder whose disk is away', async () => {
    const { app, music, call } = await setup();
    await call('POST', '/settings/library/folders', { path: music });
    await app.fileStore.scan();
    rmSync(music, { recursive: true });
    const { rootFolders } = (await call('GET', '/settings/library')).json<LibrarySettingsView>();
    expect(rootFolders[0]).toMatchObject({ readable: false, writable: false, freeBytes: null, problem: expect.stringContaining('mounted') });
  });

  it('changes only what is given: null clears, left out stays', async () => {
    const { base, downloads, save } = await setup();
    const bin = path.join(base, 'bin');
    mkdirSync(bin);
    const first = await save({ options: { searchOnAdd: false, recycleFolder: bin, qualities: ['mp3-320', 'mp3-320', 'lossless'] }, downloadPath: { remote: '/complete/', local: downloads } });
    expect(first.json()).toMatchObject({
      options: { ...DEFAULTS, searchOnAdd: false, recycleFolder: bin, qualities: ['mp3-320', 'lossless'] },
      downloadPath: { remote: '/complete', local: downloads },
    });
    const second = await save({ options: { upgradeUntil: null } });
    expect(second.json()).toMatchObject({ options: { searchOnAdd: false, recycleFolder: bin, upgradeUntil: null }, downloadPath: { remote: '/complete' } });
    const third = await save({ options: { recycleFolder: null }, downloadPath: null });
    expect(third.json()).toMatchObject({ options: { searchOnAdd: false, recycleFolder: null, upgradeUntil: null }, downloadPath: null });
    expect((await save({ options: { naming: '{artist}/{album}/{track} {title}' } })).json().namingExample).toBe('NOFX/Punk in Drublic/1 Linoleum.flac');
  });

  it('checks everything before saving anything', async () => {
    const { base, music, downloads, call, save, app } = await setup();
    await call('POST', '/settings/library/folders', { path: music });
    await app.fileStore.scan();
    const refused = async (body: object) => {
      const res = await save(body);
      expect(res.statusCode).toBe(400);
      return res.json().message as string;
    };
    expect(await refused({ options: { searchOnAdd: false, naming: '{artist}/{title}' } })).toBe('File names: Include {artist} and {album}, so albums stay apart.');
    expect(await refused({ options: { qualities: [] } })).toContain('options.qualities');
    expect(await refused({ options: { recycleFolder: music } })).toContain('because your music folder');
    expect(await refused({ options: { recycleFolder: 'bin' } })).toContain('full path');
    expect(await refused({ options: { recycleFolder: path.join(base, 'nope') } })).toContain('Not found');
    expect(await refused({ options: { searchOnAdd: false }, downloadPath: { remote: 'complete', local: downloads } })).toContain('completed downloads folder');
    expect(await refused({ downloadPath: { remote: '/', local: downloads } })).toContain('completed downloads folder');
    expect(await refused({ downloadPath: { remote: '/complete', local: music } })).toContain('separate folders');
    expect((await call('GET', '/settings/library')).json()).toMatchObject({ options: DEFAULTS, downloadPath: null });
  });

  it('is for admins, but anyone signed in may see how a scan is going', async () => {
    const { app, call, member } = await setup();
    const cookie = await member();
    expect((await call('GET', '/library/scan', undefined, cookie)).statusCode).toBe(200);
    for (const [method, url] of [
      ['GET', '/settings/library'],
      ['PUT', '/settings/library'],
      ['POST', '/settings/library/folders'],
      ['DELETE', '/settings/library/folders/1'],
      ['POST', '/library/scan'],
      ['GET', '/library/unmatched'],
    ] as const) {
      expect((await call(method, url, {}, cookie)).statusCode, url).toBe(403);
    }
    expect((await app.inject('/api/v1/library/scan')).statusCode).toBe(401);
  });

  it('streams a scanned file, and records its play', async () => {
    const { app, music, call } = await setup();
    const audio = flac({ title: 'Linoleum', artist: 'NOFX', album: 'Punk in Drublic', track: 1 });
    put(path.join(music, 'a', '1.flac'), audio);
    await call('POST', '/settings/library/folders', { path: music });
    await app.fileStore.scan();
    const res = await call('GET', '/stream/1');
    expect(res.headers['content-type']).toBe('audio/flac');
    expect(res.rawPayload.equals(audio)).toBe(true);
    expect((await call('GET', '/stream/2')).statusCode).toBe(404);
    expect((await call('POST', '/plays', { trackFileId: 1, playedAt: new Date().toISOString() })).statusCode).toBe(204);
    expect((await call('GET', '/plays')).json()).toMatchObject([{ trackFileId: 1, title: 'Linoleum', artistName: 'NOFX', albumMbid: DRUBLIC.mbid, mimeType: 'audio/flac' }]);
    expect((await call('POST', '/plays', { trackFileId: 9, playedAt: new Date().toISOString() })).statusCode).toBe(404);
  });
});
