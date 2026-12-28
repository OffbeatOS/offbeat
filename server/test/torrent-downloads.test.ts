import type { DownloadClientsView, PathMap, TorrentRules } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloads, musicHistory, releaseBlocklist, settings } from '../src/db/schema.js';
import { NzbgetClient } from '../src/integrations/nzbget/client.js';
import { SabnzbdClient } from '../src/integrations/sabnzbd/client.js';
import { GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { DELUGE_LOGIN, startFakeDeluge } from './fake-deluge.js';
import { NZBGET_LOGIN, startFakeNzbget } from './fake-nzbget.js';
import { QBITTORRENT_LOGIN, startFakeQbittorrent } from './fake-qbittorrent.js';
import { SABNZBD_KEY, startFakeSabnzbd } from './fake-sabnzbd.js';
import { TRANSMISSION_LOGIN, startFakeTransmission } from './fake-transmission.js';
import { tempFolder, tree } from './music-helpers.js';
import { magnet, makeTorrent } from './torrents.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const RELEASE = 'Boards of Canada - Geogaddi (2002) FLAC';
const HOUR = 3_600_000;
const message = (res: { json: <T>() => T }) => res.json<{ message: string }>().message;

/** The app with a qBittorrent, and a finder that hands over a torrent. */
async function setup({ torrents, pathMap = null, ...options }: { torrents?: TorrentRules; pathMap?: PathMap | null } & Parameters<typeof acquisitionApp>[1] = {}) {
  const made = await acquisitionApp(cleanup, { connect: false, downloads: { watchMs: 0 }, ...options });
  const qbit = await startFakeQbittorrent();
  cleanup.push(qbit.close);
  await made.connectProwlarr();
  const body = (over: object = {}) => ({ kind: 'qbittorrent', name: 'qBittorrent', url: qbit.url, ...QBITTORRENT_LOGIN, category: 'music', priority: 1, enabled: true, pathMap, ...(torrents ? { torrents } : {}), ...over });
  const connected = await made.call('POST', '/settings/download-clients', body());
  expect(connected.statusCode, connected.body).toBe(201);
  const client = connected.json<DownloadClientsView>().clients[0]!;
  const release = makeTorrent(RELEASE);
  const give = (file: Parameters<typeof makeTorrent>[0] | ReturnType<typeof magnet>) => {
    made.app.finder.file = async () => ({
      album: { title: 'Geogaddi', artistMbid: 'boc', artistName: 'Boards of Canada' },
      release: { id: 'r'.repeat(22), title: RELEASE, indexer: 'Tracker', protocol: 'torrent', sizeBytes: 1, ageDays: 1, seeders: 3, quality: 'lossless', confidence: 100, accepted: true, reasons: [] },
      file: typeof file === 'string' ? makeTorrent(file).file : file,
    });
  };
  give(RELEASE);
  const start = (automatic = false) => made.app.downloads.start(GEOGADDI, 'r'.repeat(22), automatic ? null : { id: 1, username: 'sam' }, { automatic });
  const torrent = () => qbit.state.torrents[0]!;
  const row = () => made.db.select().from(downloads).orderBy(downloads.id).all().at(-1)!;
  /** It finished, in a folder that exists. */
  const done = (folder = tempFolder(), over: object = {}) => {
    mkdirSync(path.join(folder, RELEASE), { recursive: true });
    Object.assign(torrent(), { state: 'seeding', progress: 1, folder: folder.replaceAll('\\', '/'), ...over });
    return folder;
  };
  return { ...made, qbit, body, client, release, give, start, torrent, row, done };
}

describe('downloading a torrent', () => {
  it('sends it to the torrent client, follows it, imports it as shared, and leaves it there', async () => {
    const { start, poll, qbit, release, torrent, row, done, fake, db } = await setup();
    await start();
    expect(torrent()).toMatchObject({ hash: release.hash, category: 'music' });
    expect(row()).toMatchObject({ protocol: 'torrent', jobId: release.hash, status: 'active', clearedAt: null });
    Object.assign(torrent(), { progress: 0.64, eta: 180 });
    expect((await poll()).inProgress).toMatchObject([{ state: 'downloading', progress: 0.64, detail: '64%, about 3 min left' }]);
    Object.assign(torrent(), { progress: 1, state: 'moving' });
    expect((await poll()).inProgress).toMatchObject([{ state: 'downloading', detail: 'Checking or moving the files in qBittorrent', canCancel: false }]);
    const folder = done();
    expect((await poll()).completed).toHaveLength(1);
    expect(fake.imports).toMatchObject([{ path: `${folder.replaceAll('\\', '/')}/${RELEASE}`, shared: true }]);
    expect(row()).toMatchObject({ status: 'imported', clearedAt: null });
    expect(qbit.state.removed).toEqual([]);
    expect(db.select().from(musicHistory).all().map((h) => h.event)).toEqual(['grabbed', 'imported']);
    expect(db.select().from(settings).where(eq(settings.key, 'downloads-sent')).get()).toBeUndefined();
  });

  it('keeps magnet links and logins out of rows, answers, and logs', async () => {
    const lines: string[] = [];
    const { give, start, poll, call, db, qbit } = await setup({ logger: { level: 'trace', stream: { write: (line: string) => void lines.push(line) } } });
    give(magnet('ab'.repeat(20), 'secret-name'));
    qbit.state.refuse = true;
    await expect(start()).rejects.toThrow('did not take this torrent');
    qbit.state.refuse = false;
    await start();
    await poll();
    const seen = JSON.stringify([db.select().from(downloads).all(), db.select().from(settings).all(), (await call('GET', '/activity')).json(), (await call('GET', '/settings/download-clients')).json()]) + lines.join('');
    expect(lines.length).toBeGreaterThan(0);
    expect(seen).not.toMatch(new RegExp(`magnet:|passkey|secret-name|${QBITTORRENT_LOGIN.password}|SID=`));
  });

  it('never goes to a Usenet client, nor the other way round', async () => {
    const { start, call, client, connectSab, sab } = await setup();
    await call('DELETE', `/settings/download-clients/${client.id}`);
    await connectSab();
    await expect(start()).rejects.toThrow('Connect a torrent client');
    expect(sab.state.added).toBe(0);
  });

  it('refuses a torrent somebody else put there, and never removes it', async () => {
    const { start, poll, qbit, torrent, release, app, done } = await setup({ torrents: { seeding: { ratio: 1, hours: null }, stalledHours: 1 } });
    await start();
    Object.assign(torrent(), { hash: 'other' });
    const theirs = { ...torrent(), hash: release.hash };
    qbit.state.torrents = [theirs];
    app.db.delete(downloads).run();
    await expect(start()).rejects.toThrow('Offbeat did not add it');
    expect(app.db.select().from(downloads).all()).toEqual([]);
    done(undefined, { ratio: 5 });
    await poll();
    await app.seeding.run();
    expect(qbit.state.torrents).toHaveLength(1);
  });

  it('takes up a torrent of its own that is still shared, without adding it again', async () => {
    const { start, poll, qbit, done, app, fake } = await setup({ torrents: { seeding: { ratio: 1, hours: null }, stalledHours: 1 } });
    await start();
    done(undefined, { ratio: 3 });
    await poll();
    await start();
    expect(qbit.state.calls.filter((call) => call === '/torrents/add')).toHaveLength(1);
    // Shared enough, but the second download still needs it.
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([]);
    await poll();
    expect(fake.imports).toHaveLength(2);
    await app.seeding.run();
    expect(qbit.state.removed).toHaveLength(1);
    expect(app.db.select().from(downloads).all().every((row) => row.status === 'imported' && row.clearedAt)).toBe(true);
  });

  it('cancels it there, with what it had so far', async () => {
    const { start, poll, call, qbit, row, release } = await setup();
    await start();
    const { id } = (await poll()).inProgress[0]!;
    expect((await call('DELETE', `/activity/${id}`)).statusCode).toBe(202);
    expect(qbit.state.removed).toEqual([{ hash: release.hash, withFiles: true }]);
    expect(row()).toMatchObject({ status: 'removed', clearedAt: expect.any(Date) });
  });

  it('gives a new torrent a minute to show up', async () => {
    const { start, poll, qbit, row, db } = await setup();
    await start();
    qbit.state.torrents = [];
    for (let i = 0; i < 4; i++) await poll();
    expect(row().status).toBe('active');
    db.update(downloads).set({ createdAt: new Date(Date.now() - 2 * 60_000) }).run();
    for (let i = 0; i < 4; i++) await poll();
    expect(row().status).toBe('removed');
  });
});

describe('a torrent nobody shares', () => {
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const stalled = async (options: Parameters<typeof setup>[0], automatic: boolean) => {
    const made = await setup(options);
    await made.start(automatic);
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(made.torrent(), { state: 'stalled', progress: 0.43 });
    return { ...made, snap: await made.poll() };
  };

  it('is shown as stalled after a while, and is given up on when Offbeat picked it', async () => {
    const { snap, poll, qbit, row, db, torrent } = await stalled({ torrents: { seeding: null, stalledHours: 24 } }, true);
    expect(snap.inProgress).toMatchObject([{ state: 'downloading', detail: '43%' }]);
    later(HOUR);
    expect((await poll()).inProgress).toMatchObject([{ state: 'stalled', progress: 0.43, detail: '43%, nobody is sharing the rest right now', canCancel: true }]);
    // Some progress starts the wait again. A client that says "downloading" without any does not.
    later(22 * HOUR);
    Object.assign(torrent(), { progress: 0.5 });
    await poll();
    later(23 * HOUR);
    torrent().state = 'downloading';
    await poll();
    torrent().state = 'stalled';
    await poll();
    expect(row().status).toBe('active');
    later(2 * HOUR);
    await poll();
    expect(row()).toMatchObject({ status: 'failed', error: 'Nobody shared the rest of it for 24 hours', clearedAt: expect.any(Date) });
    expect(qbit.state.removed).toMatchObject([{ withFiles: true }]);
    expect(db.select().from(releaseBlocklist).all()).toHaveLength(1);
    expect(db.select().from(settings).where(eq(settings.key, 'downloads-stalled')).get()).toBeUndefined();
  });

  it('is left alone when a person picked it, when it is paused, and when the rule is off', async () => {
    const own = await stalled({ torrents: { seeding: null, stalledHours: 1 } }, false);
    later(48 * HOUR);
    expect((await own.poll()).inProgress).toMatchObject([{ state: 'stalled' }]);

    const off = await stalled({ torrents: { seeding: null, stalledHours: null } }, true);
    later(48 * HOUR);
    await off.poll();
    expect(off.row().status).toBe('active');

    const paused = await stalled({ torrents: { seeding: null, stalledHours: 1 } }, true);
    paused.torrent().state = 'paused';
    later(48 * HOUR);
    expect((await paused.poll()).inProgress).toMatchObject([{ state: 'paused' }]);
    paused.torrent().state = 'stalled';
    await paused.poll();
    expect([own, off, paused].map((made) => made.qbit.state.removed)).toEqual([[], [], []]);
  });

  it('does not count the time its client was away, nor give up when it cannot be removed', async () => {
    const { poll, qbit, row } = await stalled({ torrents: { seeding: null, stalledHours: 1 }, downloads: { watchMs: 10 * 60_000 } }, true);
    qbit.state.down = true;
    await poll();
    later(48 * HOUR);
    qbit.state.down = false;
    await poll();
    expect(row().status).toBe('active');
    later(11 * 60_000);
    qbit.state.down = true;
    await poll();
    expect(row().status).toBe('active');
  });

  it('says that the client stopped it, at once', async () => {
    const { poll, torrent, row } = await stalled({}, false);
    torrent().state = 'error';
    expect((await poll()).inProgress).toMatchObject([{ state: 'stalled', detail: expect.stringContaining('stopped because of an error') }]);
    expect(row().status).toBe('active');
  });
});

describe('after the import', () => {
  const imported = async (seeding: TorrentRules['seeding'], over: object = {}) => {
    const made = await setup({ torrents: { seeding, stalledHours: 24 } });
    await made.start();
    const folder = made.done(undefined, over);
    await made.poll();
    expect(made.row().status).toBe('imported');
    return { ...made, folder };
  };

  it('removes a torrent once the ratio or the time is reached, and not before', async () => {
    const { app, qbit, torrent, row, release } = await imported({ ratio: 2, hours: 48 }, { ratio: 1.99, seeding: 48 * 3600 - 1 });
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([]);
    torrent().seeding++;
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([{ hash: release.hash, withFiles: true }]);
    expect(row()).toMatchObject({ status: 'imported', clearedAt: expect.any(Date) });
    const other = await imported({ ratio: 2, hours: null }, { ratio: 2, seeding: 1 });
    await other.app.seeding.run();
    expect(other.qbit.state.removed).toHaveLength(1);
  });

  it.each([
    ['the client leaves torrents alone', async () => imported(null, { ratio: 99 })],
    ['its files were moved since', async () => {
      const made = await imported({ ratio: 1, hours: null }, { ratio: 99 });
      made.done();
      return made;
    }],
    ['somebody added it again', async () => imported({ ratio: 1, hours: null }, { ratio: 99 }).then((made) => {
      made.torrent().added += 3600;
      return made;
    })],
    ['its files are being checked', async () => {
      const made = await imported({ ratio: 1, hours: null }, { ratio: 99 });
      made.torrent().state = 'moving';
      return made;
    }],
    ['Offbeat cannot see its folder', async () => {
      const made = await imported({ ratio: 1, hours: null }, { ratio: 99 });
      made.torrent().folder = '/nowhere/at-all';
      made.db.update(downloads).set({ path: `/nowhere/at-all/${RELEASE}` }).run();
      return made;
    }],
    ['its folder became a music folder', async () => {
      const made = await imported({ ratio: 1, hours: null }, { ratio: 99 });
      const added = await made.call('POST', '/settings/library/folders', { path: made.folder });
      expect(added.statusCode, added.body).toBe(200);
      return made;
    }],
  ])('never when %s', async (_, make) => {
    const { app, qbit } = await make();
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([]);
    expect(qbit.state.torrents).toHaveLength(1);
  });

  it('waits while the client is down, and stops caring once the torrent is gone', async () => {
    const { app, qbit, row } = await imported({ ratio: 1, hours: null }, { ratio: 99 });
    qbit.state.down = true;
    for (let i = 0; i < 4; i++) await app.seeding.run();
    expect(row().clearedAt).toBeNull();
    qbit.state.down = false;
    const [torrent] = qbit.state.torrents;
    qbit.state.torrents = [];
    for (let i = 0; i < 3; i++) await app.seeding.run();
    expect(row().clearedAt).toBeInstanceOf(Date);
    qbit.state.torrents = [torrent!];
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([]);
  });

  it('never removes one that could not be imported', async () => {
    const made = await setup({ torrents: { seeding: { ratio: 1, hours: null }, stalledHours: 24 } });
    made.fake.results = [{ status: 'blocked', reasons: ['Two tracks are missing'] }];
    await made.start();
    made.done(undefined, { ratio: 99 });
    const item = (await made.poll()).attention[0]!;
    await made.app.seeding.run();
    await made.call('POST', `/activity/${item.id}/retry`);
    await made.poll();
    await made.app.seeding.run();
    await made.call('DELETE', `/activity/${item.id}`);
    await made.app.seeding.run();
    expect(made.row().status).toBe('dismissed');
    expect(made.qbit.state.removed).toEqual([]);
  });

  it('moves the files of a dismissed one to the recycle folder, and takes it out of the client, when asked', async () => {
    const base = tempFolder();
    const [music, done] = [path.join(base, 'music'), path.join(base, 'done')];
    mkdirSync(music);
    mkdirSync(path.join(done, 'Other'), { recursive: true });
    writeFileSync(path.join(done, 'Other', '1.flac'), 'other');
    const made = await setup();
    await made.call('POST', '/settings/library/folders', { path: music });
    await made.app.fileStore.scan();
    await made.call('PUT', `/settings/download-clients/${made.client.id}`, made.body({ pathMap: { remote: '/data', local: done } }));
    // The torrent's own name has little to do with the release's.
    made.give('BoC_-_Geogaddi');
    made.fake.results = [{ status: 'blocked', reasons: ['Two tracks are missing'] }];
    await made.start();
    mkdirSync(path.join(done, 'BoC_-_Geogaddi'));
    writeFileSync(path.join(done, 'BoC_-_Geogaddi', '1.flac'), 'music');
    Object.assign(made.torrent(), { state: 'seeding', progress: 1, folder: '/data' });
    const item = (await made.poll()).attention[0]!;
    expect(item.canDeleteFiles).toBe(true);
    expect((await made.call('DELETE', `/activity/${item.id}`, { deleteFiles: true })).statusCode).toBe(202);
    expect(tree(done)).toEqual(['Other/1.flac']);
    expect(tree(music).map((file) => readFileSync(path.join(music, file), 'utf8'))).toEqual(['music']);
    expect(made.qbit.state.removed).toMatchObject([{ withFiles: false }]);
    expect(made.row()).toMatchObject({ status: 'dismissed', clearedAt: expect.any(Date) });
    expect(existsSync(path.join(done, 'Other'))).toBe(true);
  });
});

describe('a client that stops answering while it takes a release', () => {
  it('is asked whether it did, and the download goes on', async () => {
    const { start, qbit, row, poll } = await setup({ upstreamTimeoutMs: 400 });
    qbit.state.stallAdd = true;
    await start();
    expect(row()).toMatchObject({ status: 'active' });
    expect((await poll()).inProgress).toHaveLength(1);
  });

  it('is asked again before anything else is sent, also after a restart', async () => {
    const { start, app, db, qbit } = await setup({ upstreamTimeoutMs: 400, downloads: { settlesMs: 60_000 } });
    qbit.state.dropAdd = true;
    await expect(start()).rejects.toThrow('did not respond');
    expect(db.select().from(downloads).all()).toEqual([]);
    qbit.state.dropAdd = false;
    await expect(start()).rejects.toThrow('checking whether it has it');
    expect(qbit.state.calls.filter((call) => call === '/torrents/add')).toHaveLength(1);
    // While it is down there is no telling, so nothing is sent.
    qbit.state.down = true;
    await expect(start()).rejects.toThrow('HTTP 500');
    qbit.state.down = false;
    // It was only slow. The next poll finds it.
    const { hash } = makeTorrent(RELEASE);
    qbit.state.torrents.push({ hash, name: RELEASE, category: 'music', state: 'downloading', progress: 0, eta: 1, ratio: 0, seeding: 0, added: Date.now() / 1000, folder: '/d' });
    await Promise.all([app.downloads.refresh(), app.downloads.refresh()]);
    expect(db.select().from(downloads).all()).toMatchObject([{ jobId: hash, status: 'active', releaseTitle: RELEASE }]);
    await expect(start()).rejects.toThrow('already downloading');
  });

  it('gets it again once it is clear that it did not', async () => {
    const { start, db, qbit } = await setup({ upstreamTimeoutMs: 400, downloads: { settlesMs: 0 } });
    qbit.state.dropAdd = true;
    await expect(start()).rejects.toThrow('did not respond');
    qbit.state.dropAdd = false;
    await start();
    expect(db.select().from(downloads).all()).toHaveLength(1);
  });

  it('can be looked up in NZBGet by the ticket, and in SABnzbd by name and category', async () => {
    const [nzbget, sab] = [await startFakeNzbget(), await startFakeSabnzbd()];
    cleanup.push(nzbget.close, sab.close);
    const file = { kind: 'nzb', content: new TextEncoder().encode('<nzb/>') } as const;
    const one = new NzbgetClient({ url: nzbget.url, ...NZBGET_LOGIN, timeoutMs: 400 });
    const ticket = one.ticket();
    nzbget.state.stallAppend = true;
    await expect(one.add(file, RELEASE, 'Music', ticket)).rejects.toMatchObject({ maybeTaken: true });
    expect(await one.sent(ticket)).toEqual([ticket]);
    nzbget.finish();
    expect(await one.sent(ticket)).toEqual([ticket]);
    expect(await one.sent('else')).toEqual([]);

    const two = new SabnzbdClient({ url: sab.url, apiKey: SABNZBD_KEY, timeoutMs: 400 });
    expect(await two.sent(two.ticket(file, RELEASE), 'music')).toEqual([]);
    const id = await two.add(file, RELEASE, 'music');
    sab.state.jobs[0]!.name = RELEASE.replace(/[()]/g, '_');
    expect(await two.sent(RELEASE, 'music')).toEqual([id]);
    expect(await two.sent(RELEASE, 'movies')).toEqual([]);
    Object.assign(sab.state.jobs[0]!, { finished: true, status: 'Completed' });
    expect(await two.sent(RELEASE, 'music')).toEqual([id]);
  });

  it('does not take an earlier SABnzbd job of the same name for the one it sent', async () => {
    const { app, db, start, sab } = await acquisitionApp(cleanup, { upstreamTimeoutMs: 400, downloads: { settlesMs: 0 } });
    await start();
    db.update(downloads).set({ status: 'imported' }).run();
    sab.state.stallAdd = 'drop';
    expect((await start()).statusCode).toBe(422);
    await app.downloads.refresh();
    expect(db.select().from(downloads).all()).toHaveLength(1);
    sab.state.stallAdd = 'take';
    expect((await start()).statusCode).toBe(202);
    expect(db.select().from(downloads).all().map((row) => row.jobId)).toEqual(['SABnzbd_nzo_1', 'SABnzbd_nzo_2']);
  });
});

describe('torrent client settings', () => {
  it('saves each kind, checks it, and shows no password', async () => {
    const { call, body, client } = await setup();
    const [deluge, transmission] = [await startFakeDeluge(), await startFakeTransmission()];
    cleanup.push(deluge.close, transmission.close);
    expect(client).toMatchObject({ kind: 'qbittorrent', username: 'admin', torrents: { seeding: null, stalledHours: 24 } });
    const add = (over: object) => call('POST', '/settings/download-clients', { ...body(), ...over });
    const wrongLabel = await add({ kind: 'deluge', name: 'Deluge', url: deluge.url, ...DELUGE_LOGIN, category: 'tunes' });
    expect(message(wrongLabel)).toBe('Deluge has no label called tunes. It has: movies, music.');
    const rules = { seeding: { ratio: 1.5, hours: null }, stalledHours: null };
    expect((await add({ kind: 'deluge', name: 'Deluge', url: deluge.url, ...DELUGE_LOGIN, torrents: rules })).statusCode).toBe(201);
    const last = await add({ kind: 'transmission', name: 'Transmission', url: transmission.url, ...TRANSMISSION_LOGIN, category: 'anything' });
    expect(last.json<DownloadClientsView>().clients).toMatchObject([
      { kind: 'qbittorrent' },
      { kind: 'deluge', username: null, torrents: rules },
      { kind: 'transmission', url: `${transmission.url}/transmission`, category: 'anything' },
    ]);
    expect(last.body).not.toMatch(/secret/);
    expect(message(await add({ name: 'q', password: undefined }))).toContain('Enter the password');
    // Neither a ratio nor a time could be read as "at once".
    expect((await add({ name: 'q', torrents: { seeding: { ratio: null, hours: null }, stalledHours: 1 } })).statusCode).toBe(400);
    const changed = await call('PUT', `/settings/download-clients/${client.id}`, body({ password: undefined, name: 'Q' }));
    expect(changed.statusCode).toBe(200);
    expect(changed.json<DownloadClientsView>().clients[0]).toMatchObject({ name: 'Q', torrents: { seeding: null, stalledHours: 24 } });
  });
});
