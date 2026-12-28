import type { DownloadClientsView } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, releaseBlocklist, settings } from '../src/db/schema.js';
import { NzbgetClient } from '../src/integrations/nzbget/client.js';
import { acquisitionApp } from './acquisition-setup.js';
import { NZBGET_LOGIN, startFakeNzbget } from './fake-nzbget.js';
import { SABNZBD_KEY, startFakeSabnzbd } from './fake-sabnzbd.js';
import { tempFolder, tree } from './music-helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
const RELEASE = 'Boards of Canada - Geogaddi (2002) FLAC';

async function setup(options: Parameters<typeof acquisitionApp>[1] = {}) {
  const made = await acquisitionApp(cleanup, options);
  const nzbget = await startFakeNzbget();
  cleanup.push(() => nzbget.close());
  const nzbgetBody = (over: object = {}) => ({ kind: 'nzbget', name: 'NZBGet', url: nzbget.url, ...NZBGET_LOGIN, category: 'music', priority: 2, enabled: true, pathMap: null, ...over });
  const connectNzbget = (over: object = {}) => made.call('POST', '/settings/download-clients', nzbgetBody(over));
  const list = async () => (await made.call('GET', '/settings/download-clients')).json<DownloadClientsView>();
  const put = (id: string, body: object) => made.call('PUT', `/settings/download-clients/${id}`, body);
  return { ...made, nzbget, nzbgetBody, connectNzbget, list, put };
}
const message = (res: { json: <T>() => T }) => res.json<{ message: string }>().message;

describe('download client settings', () => {
  it('checks a client before saving it, encrypts the list, and never shows a key or password', async () => {
    const { db, connectSab, connectNzbget, list, sab, nzbget } = await setup({ connect: false });
    expect((await connectSab({ category: 'Music' })).statusCode).toBe(201);
    expect((await connectNzbget({ url: `${nzbget.url}/jsonrpc` })).statusCode).toBe(201);
    const { clients } = await list();
    expect(clients).toMatchObject([
      { id: 'sabnzbd', kind: 'sabnzbd', url: sab.url, keyEnding: 'bkey', username: null, category: 'music', enabled: true, pathMap: null },
      { kind: 'nzbget', url: nzbget.url, keyEnding: null, username: 'nzbget', category: 'Music' },
    ]);
    const secrets = new RegExp(`${SABNZBD_KEY}|${NZBGET_LOGIN.password}`);
    expect(JSON.stringify(clients)).not.toMatch(secrets);
    const row = db.select().from(settings).where(eq(settings.key, 'download-clients')).get()!;
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toMatch(secrets);
    expect([...sab.state.addresses, ...nzbget.state.addresses].join()).not.toMatch(secrets);
  });

  it('says what is wrong, and saves nothing', async () => {
    const { connectSab, connectNzbget, list, nzbget } = await setup({ connect: false });
    const refused = async (res: Awaited<ReturnType<typeof connectSab>>, status = 422) => {
      expect(res.statusCode).toBe(status);
      return message(res);
    };
    expect(await refused(await connectSab({ apiKey: 'nope' }))).toContain('rejected the API key');
    expect(await refused(await connectSab({ category: 'tunes' }))).toContain('It has: movies, music.');
    expect(await refused(await connectSab({ url: 'sabnzbd:8080' }))).toMatch(/must start with|full address/);
    expect(await refused(await connectNzbget({ password: 'nope' }))).toContain('refused the username or password');
    expect(await refused(await connectNzbget({ category: 'tunes' }))).toContain('It has: Movies, Music.');
    expect(await refused(await connectNzbget({ password: undefined }))).toContain('Enter the password');
    nzbget.state.version = '16.4';
    expect(await refused(await connectNzbget())).toContain('version 18 or newer');
    nzbget.state.down = true;
    expect(await refused(await connectNzbget())).toContain('HTTP 500');
    expect((await list()).clients).toEqual([]);
  });

  it('sends a saved key or password only to the address it was saved for', async () => {
    const { connectNzbget, list, put, sabnzbd, nzbgetBody, nzbget } = await setup();
    await connectNzbget();
    const other = await startFakeSabnzbd();
    const otherNzbget = await startFakeNzbget();
    cleanup.push(other.close, otherNzbget.close);
    const id = (await list()).clients[1]!.id;
    expect((await put('sabnzbd', sabnzbd({ url: other.url, apiKey: undefined }))).statusCode).toBe(422);
    expect((await put(id, nzbgetBody({ url: otherNzbget.url, password: undefined }))).statusCode).toBe(422);
    expect((await put(id, nzbgetBody({ username: 'other', password: undefined }))).statusCode).toBe(422);
    expect([...other.state.addresses, ...otherNzbget.state.addresses]).toEqual([]);
    expect((await put('sabnzbd', sabnzbd({ apiKey: undefined, name: 'Main' }))).statusCode).toBe(200);
    expect((await put(id, nzbgetBody({ url: `${nzbget.url}/`, password: undefined, priority: 1 }))).statusCode).toBe(200);
    expect((await list()).clients.map((c) => c.name)).toEqual(['Main', 'NZBGet']);
    expect(message(await put(id, nzbgetBody({ name: 'main' })))).toContain('Another download client is called main');
    expect((await put(id, sabnzbd())).statusCode).toBe(422);
    expect((await put('nzbget-0', nzbgetBody())).statusCode).toBe(404);
  });

  it('can turn off a client that is down', async () => {
    const { put, sabnzbd, sab, find } = await setup();
    sab.state.down = true;
    expect((await put('sabnzbd', sabnzbd())).statusCode).toBe(422);
    expect((await put('sabnzbd', sabnzbd({ enabled: false }))).statusCode).toBe(200);
    expect((await find()).canDownload).toBe(false);
  });

  it('checks the two paths of the finished downloads folder', async () => {
    const { app, call, put, sabnzbd, list } = await setup();
    const base = tempFolder();
    const [music, done] = [path.join(base, 'music'), path.join(base, 'done')];
    mkdirSync(music);
    mkdirSync(done);
    await call('POST', '/settings/library/folders', { path: music });
    await app.fileStore.scan();
    const save = (pathMap: object) => put('sabnzbd', sabnzbd({ pathMap }));
    expect(message(await save({ remote: 'complete', local: done }))).toContain("SABnzbd's completed downloads folder");
    expect(message(await save({ remote: '/', local: done }))).toContain('completed downloads folder');
    expect(message(await save({ remote: '/complete', local: music }))).toContain('separate folders');
    expect(message(await save({ remote: '/complete', local: path.join(base, 'nope') }))).toContain('Not found');
    expect((await save({ remote: '/complete/', local: done })).statusCode).toBe(200);
    expect((await list()).clients[0]!.pathMap).toEqual({ remote: '/complete', local: done });
    expect(message(await call('POST', '/settings/library/folders', { path: done }))).toContain('separate folders');
  });
});

describe('a SABnzbd connected before there could be several', () => {
  const old = (made: Awaited<ReturnType<typeof setup>>, pathMap: object) => {
    made.app.settings.set('sabnzbd', { url: made.sab.url, apiKey: SABNZBD_KEY, category: 'music' }, { encrypted: true });
    made.app.settings.set('download-path', pathMap, { encrypted: false });
  };

  it('keeps working with its downloads and paths, and moves into the list when something is saved', async () => {
    const made = await setup({ connect: false });
    const { app, db, call, connectNzbget, connectProwlarr, list, start, poll, finish, fake } = made;
    const base = tempFolder();
    const pathMap = { remote: '/complete', local: base };
    old(made, pathMap);
    await connectProwlarr();
    expect((await list()).clients).toMatchObject([{ id: 'sabnzbd', name: 'SABnzbd', category: 'music', enabled: true, pathMap }]);
    expect((await start()).statusCode).toBe(202);
    expect(db.select().from(downloads).get()).toMatchObject({ clientId: 'sabnzbd' });

    await connectNzbget();
    expect((await list()).clients.map((c) => c.name)).toEqual(['SABnzbd', 'NZBGet']);
    expect(app.settings.has('sabnzbd') || app.settings.has('download-path')).toBe(false);
    mkdirSync(path.join(base, 'album'));
    finish({ storage: '/complete/album' });
    await poll();
    expect(fake.imports).toMatchObject([{ path: '/complete/album', pathMap }]);
    await call('DELETE', '/settings/download-clients/sabnzbd');
    expect((await list()).clients.map((c) => c.name)).toEqual(['NZBGet']);
  });

  it('offers paths that were saved without a client to the first one', async () => {
    const { app, list, connectSab } = await setup({ connect: false });
    const pathMap = { remote: '/complete', local: tempFolder() };
    app.settings.set('download-path', pathMap, { encrypted: false });
    expect(await list()).toEqual({ clients: [], suggestedPathMap: pathMap });
    await connectSab({ pathMap });
    expect(await list()).toMatchObject({ clients: [{ pathMap }], suggestedPathMap: null });
  });
});

describe('several clients', () => {
  it('tries them in order of priority, and the next when one is down or refuses', async () => {
    const { db, connectNzbget, start, sab, nzbget, put, sabnzbd } = await setup();
    await connectNzbget();
    await start();
    expect([sab.state.added, nzbget.state.queue.length]).toEqual([1, 0]);
    const again = async () => {
      db.delete(downloads).run();
      return start();
    };
    sab.state.down = true;
    expect((await again()).statusCode).toBe(202);
    expect(nzbget.state.queue).toHaveLength(1);
    expect(db.select().from(downloads).get()!.clientId).toMatch(/^nzbget-/);
    sab.state.down = false;
    sab.state.refuse = true;
    await again();
    expect(nzbget.state.queue).toHaveLength(2);
    sab.state.refuse = false;
    await put('sabnzbd', sabnzbd({ priority: 9 }));
    await again();
    expect(nzbget.state.queue).toHaveLength(3);
    nzbget.state.refuse = true;
    sab.state.down = true;
    const none = await again();
    expect(none.statusCode).toBe(422);
    // The one that answered knows more about the release than the one that is down.
    expect(message(none)).toContain('NZBGet did not take this download');
  });

  it('does not send a release to the next one when the first may have taken it', async () => {
    const { db, connectNzbget, start, sab, nzbget, put, sabnzbd } = await setup({ upstreamTimeoutMs: 400 });
    await connectNzbget({ priority: 1, name: 'First' });
    await put('sabnzbd', sabnzbd({ priority: 2 }));
    nzbget.state.stallAppend = true;
    // It did take it, as asking again shows.
    expect((await start()).statusCode).toBe(202);
    expect(db.select().from(downloads).all()).toMatchObject([{ status: 'active', clientId: expect.stringContaining('nzbget') }]);
    expect(nzbget.state.queue).toHaveLength(1);
    expect(sab.state.added).toBe(0);
  });

  it('follows each in its own client, and one being down does not hide the other', async () => {
    const { db, connectNzbget, start, poll, sab, nzbget } = await setup();
    await connectNzbget();
    await start();
    db.insert(downloads)
      .values({ jobId: 'x', clientId: 'gone', albumMbid: 'other', albumTitle: 'Other', artistMbid: 'a', artistName: 'A', releaseTitle: 'R', indexer: 'I', quality: 'lossless' })
      .run();
    db.update(downloads).set({ albumMbid: 'first' }).where(eq(downloads.jobId, 'SABnzbd_nzo_1')).run();
    sab.state.refuse = true;
    await start();
    sab.state.refuse = false;
    sab.state.down = true;
    nzbget.state.queue[0]!.Status = 'DOWNLOADING';
    nzbget.state.queue[0]!.RemainingSizeMB = 100;
    nzbget.state.rate = 1024 * 1024;
    const snap = await poll();
    expect(snap.error).toBe('SABnzbd: SABnzbd returned an error (HTTP 500). Check its log.');
    // Nobody can say anything about the one whose client is not there.
    expect(snap.inProgress).toMatchObject([
      { state: 'downloading', progress: 0.75, detail: '75%, about 1 min left' },
      { state: 'queued', detail: 'Waiting in SABnzbd' },
    ]);
  });

  it('forgetting a client ends what it was doing, so the album can be downloaded again', async () => {
    const { db, call, connectNzbget, start, nzbget } = await setup();
    await connectNzbget();
    await start();
    await call('DELETE', '/settings/download-clients/sabnzbd');
    expect(db.select().from(downloads).get()).toMatchObject({ status: 'removed' });
    expect((await start()).statusCode).toBe(202);
    expect(nzbget.state.queue).toHaveLength(1);
  });
});

describe('NZBGet', () => {
  const only = async () => {
    const made = await setup({ connect: false });
    await made.connectProwlarr();
    await made.connectNzbget();
    return made;
  };

  it('takes a release, is followed to the end, and is cleaned up after the import', async () => {
    const { start, poll, nzbget, fake } = await only();
    const folder = tempFolder();
    expect((await start()).statusCode).toBe(202);
    const item = nzbget.state.queue[0]!;
    expect(item).toMatchObject({ NZBName: RELEASE, Category: 'Music', dupeMode: 'FORCE', nzb: expect.stringContaining('<nzb') });
    expect(item.Parameters).toMatchObject([{ Name: 'offbeat' }]);
    expect((await poll()).inProgress).toMatchObject([{ state: 'queued', detail: 'Waiting in NZBGet' }]);
    nzbget.state.paused = true;
    expect((await poll()).inProgress).toMatchObject([{ state: 'paused' }]);
    nzbget.state.paused = false;
    item.Status = 'UNPACKING';
    expect((await poll()).inProgress).toMatchObject([{ state: 'processing', canCancel: false }]);
    // Another job in the history, from before NZBGet's numbers started again.
    nzbget.state.history.push({ ...item, Parameters: [], Status: 'FAILURE/PAR' });
    nzbget.finish({ DestDir: '/somewhere/else', FinalDir: folder });
    expect((await poll()).completed).toHaveLength(1);
    expect(fake.imports).toMatchObject([{ path: folder }]);
    await expect.poll(() => nzbget.state.calls).toContain('HistoryFinalDelete');
  });

  it('says why a download failed, clears it there, and cancels', async () => {
    const { call, start, poll, nzbget } = await only();
    await start();
    nzbget.finish({ Status: 'WARNING/PASSWORD' });
    expect((await poll()).attention[0]!.reason).toContain('NZBGet could not finish this download: It is protected with a password.');
    await expect.poll(() => nzbget.state.history).toEqual([]);
    await start();
    const { id } = (await poll()).inProgress[0]!;
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(202);
    expect(nzbget.state.queue).toEqual([]);
    expect(nzbget.state.calls).toContain('GroupFinalDelete');
  });

  it('reads every outcome in the history', async () => {
    const fake = await startFakeNzbget();
    cleanup.push(fake.close);
    const client = new NzbgetClient({ url: fake.url, ...NZBGET_LOGIN });
    const outcome = async (Status: string) => {
      const id = await client.add({ kind: 'nzb', content: new TextEncoder().encode('<nzb/>') }, 'x', 'Music');
      fake.finish({ Status, DestDir: '/done' });
      const [job] = await client.jobs([id]);
      return job && [job.state, job.error];
    };
    expect(await outcome('SUCCESS/HEALTH')).toEqual(['completed', null]);
    expect(await outcome('WARNING/SCRIPT')).toEqual(['completed', null]);
    expect(await outcome('WARNING/HEALTH')).toEqual(['failed', 'Too much of it is missing from Usenet']);
    expect(await outcome('DELETED/DUPE')).toEqual(['failed', 'NZBGet skipped it as a duplicate']);
    expect(await outcome('FAILURE/NEW')).toEqual(['failed', 'NZBGet says FAILURE/NEW']);
    expect(await outcome('DELETED/MANUAL')).toBeUndefined();
    await expect(client.forget('nothing-like-it')).resolves.toBeUndefined();
  });
});

describe('dismissing a blocked download', () => {
  /** A blocked download whose files are in a real folder, beside another download. */
  async function blocked(storage = RELEASE) {
    const made = await setup();
    const base = tempFolder();
    const [music, done] = [path.join(base, 'music'), path.join(base, 'done')];
    mkdirSync(music);
    mkdirSync(path.join(done, RELEASE, 'Scans'), { recursive: true });
    mkdirSync(path.join(done, 'Other'));
    for (const file of [`${RELEASE}/1.flac`, `${RELEASE}/Scans/a.jpg`, 'Other/1.flac']) writeFileSync(path.join(done, file), file);
    await made.call('POST', '/settings/library/folders', { path: music });
    await made.app.fileStore.scan();
    const pathMap = { remote: '/complete', local: done };
    await made.put('sabnzbd', made.sabnzbd({ pathMap }));
    made.fake.results = [{ status: 'blocked', reasons: ['Two tracks are missing'] }];
    await made.start();
    made.finish({ storage: storage ? `/complete/${storage}` : '/complete' });
    const item = (await made.poll()).attention[0]!;
    const dismiss = (body: object) => made.call('DELETE', `/activity/${item.id}`, body);
    return { ...made, base, music, done, item, dismiss };
  }

  it('leaves the files and the job alone unless asked', async () => {
    const { dismiss, done, sab, item, db } = await blocked();
    expect(item).toMatchObject({ state: 'import-blocked', canDeleteFiles: true });
    expect((await dismiss({})).statusCode).toBe(202);
    expect(tree(done)).toHaveLength(3);
    expect(sab.state.jobs).toHaveLength(1);
    expect(db.select().from(releaseBlocklist).all()).toHaveLength(1);
  });

  it('moves the files to the recycle folder and clears the job when asked, touching nothing else', async () => {
    const { dismiss, done, music, sab, poll } = await blocked();
    expect((await dismiss({ deleteFiles: true })).statusCode).toBe(202);
    expect(tree(done)).toEqual(['Other/1.flac']);
    expect(existsSync(path.join(done, RELEASE))).toBe(false);
    const day = new Date().toISOString().slice(0, 10);
    expect(tree(music)).toEqual([`.offbeat-recycle/${day}/Downloads/${RELEASE}/1.flac`, `.offbeat-recycle/${day}/Downloads/${RELEASE}/Scans/a.jpg`]);
    expect(sab.state.jobs).toEqual([]);
    expect(sab.state.filesDeleted).toBe(0);
    expect((await poll()).attention).toEqual([]);
  });

  it.each([
    ['a folder that may hold other downloads', '', 'not inside|outside'],
    ['a folder with another name', 'Other', 'not sure'],
  ])('refuses %s, and keeps the item', async (_, storage, why) => {
    const { dismiss, done, poll, sab } = await blocked(storage);
    const res = await dismiss({ deleteFiles: true });
    expect(res.statusCode).toBe(422);
    expect(message(res)).toMatch(new RegExp(why));
    expect(tree(done)).toHaveLength(3);
    expect(sab.state.jobs).toHaveLength(1);
    expect((await poll()).attention).toHaveLength(1);
  });

  it('refuses a link that leads out of the downloads folder', async () => {
    const { dismiss, done, base, db } = await blocked();
    const outside = path.join(base, `${RELEASE} elsewhere`);
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'a.flac'), 'a');
    symlinkSync(outside, path.join(done, 'link'), 'junction');
    db.update(downloads).set({ path: '/complete/link' }).run();
    expect(message(await dismiss({ deleteFiles: true }))).toContain('leads outside');
    expect(tree(outside)).toEqual(['a.flac']);
  });

  it('is fine with files that are gone, but not with a folder it cannot see', async () => {
    const { dismiss, db, done } = await blocked();
    const missing = `offbeat-${randomBytes(4).toString('hex')}`;
    db.update(downloads).set({ path: `/complete/${missing}/${RELEASE}` }).run();
    expect(message(await dismiss({ deleteFiles: true }))).toContain('cannot find');
    db.update(downloads).set({ path: `/complete/${missing}` }).run();
    expect((await dismiss({ deleteFiles: true })).statusCode).toBe(202);
    expect(tree(done)).toHaveLength(3);
  });

  it('keeps the item when the client cannot be reached, so it can be tried again', async () => {
    const { dismiss, sab, poll } = await blocked();
    sab.state.down = true;
    expect((await dismiss({ deleteFiles: true })).statusCode).toBe(422);
    expect((await poll()).attention).toHaveLength(1);
    sab.state.down = false;
    expect((await dismiss({ deleteFiles: true })).statusCode).toBe(202);
    expect(sab.state.jobs).toEqual([]);
  });
});
