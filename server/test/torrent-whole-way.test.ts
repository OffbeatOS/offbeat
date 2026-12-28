import type { AlbumReleases, DownloadClientsView } from '@offbeat/shared';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { downloads, musicAlbums, musicFiles } from '../src/db/schema.js';
import { BOC, GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { flac, put } from './audio-files.js';
import { FakeMetadata } from './fake-metadata.js';
import { QBITTORRENT_LOGIN, startFakeQbittorrent } from './fake-qbittorrent.js';
import { TORZNAB_KEY, startFakeTorznab } from './fake-torznab.js';
import { tempFolder, tree } from './music-helpers.js';
import { makeTorrent } from './torrents.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const RELEASE = 'Boards of Canada - Geogaddi (2002) FLAC';
const TITLES = ['Ready Lets Go', 'Music Is Math', 'Beware the Friendly Stranger'];

/** Everything real but the servers at the other end: a torrent site, a torrent client, and MusicBrainz. */
async function setup() {
  const db = openDatabase(':memory:');
  const album = { mbid: GEOGADDI, title: 'Geogaddi', artist: { mbid: BOC.mbid, name: BOC.name }, date: '2002-02-18', releases: [{ mbid: 'geogaddi-release', tracks: TITLES.map((title) => ({ title })) }] };
  const metadata = new FakeMetadata(db, [album]);
  const made = await acquisitionApp(cleanup, { connect: false, db, music: { library: metadata }, files: { scanEveryMs: null } });
  const [site, qbit] = [await startFakeTorznab(), await startFakeQbittorrent()];
  cleanup.push(site.close, qbit.close);
  const base = tempFolder();
  const [music, shared] = [path.join(base, 'music'), path.join(base, 'torrents')];
  for (const folder of [music, shared]) mkdirSync(folder);
  await made.app.fileStore.folders.add(music);

  const torrent = makeTorrent(RELEASE);
  site.state.results = () => [{ title: RELEASE, seeders: 8 }];
  site.state.file = Buffer.from(torrent.file.content).toString();
  const indexer = { kind: 'torznab', name: 'Site', url: site.url, apiKey: TORZNAB_KEY, categories: [3000], enabled: true, priority: 25 };
  expect((await made.call('POST', '/settings/indexers', indexer)).statusCode).toBe(201);
  const client = {
    kind: 'qbittorrent', name: 'qBittorrent', url: qbit.url, ...QBITTORRENT_LOGIN, category: 'music', priority: 1, enabled: true,
    pathMap: { remote: '/data/torrents', local: shared }, torrents: { seeding: { ratio: 2, hours: null }, stalledHours: 24 },
  };
  const connected = await made.call('POST', '/settings/download-clients', client);
  expect(connected.statusCode, connected.body).toBe(201);
  expect(connected.json<DownloadClientsView>().clients).toHaveLength(1);

  /** The client got all of it. */
  const finish = () => {
    TITLES.forEach((title, i) => put(path.join(shared, RELEASE, `${i + 1}.flac`), flac({ title, artist: BOC.name, album: 'Geogaddi', track: i + 1 }, { fill: 60 + i })));
    Object.assign(qbit.state.torrents[0]!, { state: 'seeding', progress: 1, folder: '/data/torrents', ratio: 0.1 });
  };
  /** Names, bytes, times, and which file each is. */
  const look = () =>
    tree(shared).map((name) => {
      const { ino, mtimeMs } = statSync(path.join(shared, name));
      return { name, ino, mtimeMs, bytes: readFileSync(path.join(shared, name)).toString('base64') };
    });
  return { ...made, metadata, music, shared, site, qbit, torrent, finish, look };
}

describe('a torrent, the whole way', () => {
  it('is found on a torrent site, sent, imported, still shared, and removed once it was shared enough', async () => {
    const { app, call, db, download, poll, music, shared, site, qbit, torrent, finish, look } = await setup();
    const found = (await call('GET', `/albums/${GEOGADDI}/releases`)).json<AlbumReleases>();
    expect(found).toMatchObject({ downloadable: ['torrent'], canDownload: true, releases: [{ title: RELEASE, protocol: 'torrent', seeders: 8, accepted: true }] });
    const res = await download(found.releases[0]!.id);
    expect(res.statusCode, res.body).toBe(202);
    expect(site.state.downloads).toHaveLength(1);
    expect(qbit.state.torrents).toMatchObject([{ hash: torrent.hash, category: 'music' }]);
    expect((await poll()).inProgress).toMatchObject([{ albumTitle: 'Geogaddi', state: 'downloading' }]);

    finish();
    const before = look();
    const after = await poll();
    expect(after.attention).toEqual([]);
    expect(after.completed).toMatchObject([{ albumTitle: 'Geogaddi' }]);
    expect(db.select().from(downloads).get()).toMatchObject({ status: 'imported', protocol: 'torrent', jobId: torrent.hash, clearedAt: null });

    // Still there, still in the client, and not one byte or name of it changed.
    expect(look()).toEqual(before);
    expect(qbit.state.torrents).toHaveLength(1);
    expect(qbit.state.removed).toEqual([]);
    const files = db.select().from(musicFiles).all();
    expect(files).toHaveLength(3);
    expect(files.every((file) => file.path.startsWith(music))).toBe(true);
    expect(files.map((file) => statSync(file.path).ino).sort()).toEqual(before.map((file) => file.ino).sort());

    await app.seeding.run();
    expect(qbit.state.torrents).toHaveLength(1);
    qbit.state.torrents[0]!.ratio = 2;
    await app.seeding.run();
    expect(qbit.state.removed).toEqual([{ hash: torrent.hash, withFiles: true }]);
    expect(db.select().from(downloads).get()!.clearedAt).toBeInstanceOf(Date);
    // The real client deletes its files with it. The library's are untouched by that.
    rmSync(path.join(shared, RELEASE), { recursive: true });
    expect(tree(music)).toHaveLength(3);
    expect(files.map((file) => readFileSync(file.path).toString('base64')).sort()).toEqual(before.map((file) => file.bytes).sort());
  });

  it('is picked by Offbeat itself, too', async () => {
    const { app, db, metadata, poll, music, finish, qbit } = await setup();
    const { album } = await metadata.ensureAlbum(GEOGADDI);
    db.update(musicAlbums).set({ monitored: true }).run();
    app.acquisition.search([album.id]);
    await app.acquisition.idle();
    expect(db.select().from(downloads).all()).toMatchObject([{ protocol: 'torrent', automatic: true, status: 'active' }]);
    finish();
    await poll();
    expect(db.select().from(downloads).get()!.status).toBe('imported');
    expect(tree(music)).toHaveLength(3);
    expect(qbit.state.torrents).toHaveLength(1);
  });
});
