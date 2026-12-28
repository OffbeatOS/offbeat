import { afterEach, describe, expect, it } from 'vitest';
import type { DownloadClient } from '../src/downloads/client.js';
import { join } from '../src/integrations/torrent-http.js';
import { torrentIds } from '../src/downloads/torrent-file.js';
import { DelugeClient, normalizeDelugeUrl } from '../src/integrations/deluge/client.js';
import { QbittorrentClient, normalizeQbittorrentUrl } from '../src/integrations/qbittorrent/client.js';
import { TransmissionClient, normalizeTransmissionUrl } from '../src/integrations/transmission/client.js';
import { DELUGE_LOGIN, startFakeDeluge } from './fake-deluge.js';
import { QBITTORRENT_LOGIN, startFakeQbittorrent } from './fake-qbittorrent.js';
import { TRANSMISSION_LOGIN, startFakeTransmission } from './fake-transmission.js';
import { type FakeTorrent, magnet, makeTorrent } from './torrents.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
async function started<T extends { close: () => Promise<unknown> }>(fake: Promise<T>): Promise<T> {
  const made = await fake;
  cleanup.push(made.close);
  return made;
}
const HASH = 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a';

describe('reading torrents', () => {
  it('knows the ids of a file and of a magnet link', () => {
    const one = makeTorrent('Geogaddi');
    expect(torrentIds(one.file)).toEqual([one.hash]);
    const both = makeTorrent('Geogaddi', { v2: true });
    expect(torrentIds(both.file)).toEqual([both.hash, both.v2]);
    expect(torrentIds(magnet(HASH.toUpperCase()))).toEqual([HASH]);
    // The same hash, in the older way to write it.
    expect(torrentIds({ kind: 'magnet', uri: 'magnet:?xt=urn:btih:YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK' })).toEqual([HASH]);
    expect(torrentIds({ kind: 'magnet', uri: `magnet:?xt.1=urn:btih:${HASH}&xt.2=urn:btmh:1220${'ab'.repeat(32)}` })).toEqual([HASH, 'ab'.repeat(20)]);
  });

  it.each(['', 'd', '<html>', 'd4:infod4:name', 'd4:info5:helloe', 'd4:name1:xe', `d4:info${'l'.repeat(5000)}`, 'd99999999:x', 'd4:infod6:piecesi1ee', 'di1e1:xe'])('refuses %j', (bad) => {
    expect(() => torrentIds({ kind: 'torrent', content: new Uint8Array(Buffer.from(bad)) })).toThrow(/torrent/);
  });

  it.each(['magnet:?dn=x', 'magnet:?xt=urn:btih:123', 'http://x.test/?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a', 'nonsense'])('refuses the link %j', (uri) => {
    expect(() => torrentIds({ kind: 'magnet', uri })).toThrow('names no torrent');
  });
});

const KINDS = {
  qbittorrent: { start: startFakeQbittorrent, make: (url: string, over = {}) => new QbittorrentClient({ url, ...QBITTORRENT_LOGIN, timeoutMs: 400, ...over }), password: QBITTORRENT_LOGIN.password },
  transmission: { start: startFakeTransmission, make: (url: string, over = {}) => new TransmissionClient({ url, ...TRANSMISSION_LOGIN, timeoutMs: 400, ...over }), password: TRANSMISSION_LOGIN.password },
  deluge: { start: startFakeDeluge, make: (url: string, over = {}) => new DelugeClient({ url, ...DELUGE_LOGIN, timeoutMs: 400, ...over }), password: DELUGE_LOGIN.password },
} as const;

describe.each(Object.entries(KINDS))('%s', (kind, { start, make, password }) => {
  const setup = async () => {
    const fake = await started<Awaited<ReturnType<typeof startFakeQbittorrent>> | Awaited<ReturnType<typeof startFakeTransmission>> | Awaited<ReturnType<typeof startFakeDeluge>>>(start());
    const client: DownloadClient = make(fake.url);
    const only = async () => (await client.jobs(fake.state.torrents.map((torrent) => torrent.hash)))[0]!;
    return { fake, client, only };
  };

  it('takes files and magnet links, and tells what it has', async () => {
    const { fake, client } = await setup();
    const { file, hash } = makeTorrent('Geogaddi');
    expect(await client.sent(client.ticket(file, 'Geogaddi'), 'music')).toEqual([]);
    expect(await client.add(file, 'Geogaddi', 'music')).toBe(hash);
    expect(await client.sent(client.ticket(file, 'Geogaddi'), 'music')).toEqual([hash]);
    expect(await client.add(magnet(HASH), 'x', 'music')).toBe(HASH);
    expect(fake.state.torrents.map((torrent) => [torrent.name, torrent.category])).toEqual([['Geogaddi', 'music'], ['x', 'music']]);
    expect((await client.jobs([hash, 'f'.repeat(40)])).map((job) => job.id)).toEqual([hash]);
    expect(await client.jobs([])).toEqual([]);
    // The password never goes in an address.
    expect(fake.state.addresses.join()).not.toMatch(new RegExp(`${password}|passkey`));
  });

  it('says how a download is going, in the same words as the others', async () => {
    const { fake, client, only } = await setup();
    await client.add(makeTorrent('Geogaddi').file, 'Geogaddi', 'music');
    const torrent = fake.state.torrents[0]!;
    const now = async (over: Partial<FakeTorrent>) => {
      Object.assign(torrent, over);
      return only();
    };
    expect(await now({ progress: 0.25, eta: 3725 })).toMatchObject({ state: 'downloading', progress: 0.25, timeLeft: '01:02:05', error: null });
    expect(await now({ state: 'stalled' })).toMatchObject({ state: 'stalled', timeLeft: null, error: null });
    expect(await now({ state: 'queued' })).toMatchObject({ state: 'queued' });
    expect(await now({ state: 'paused' })).toMatchObject({ state: 'paused' });
    const broken = await now({ state: 'error' });
    expect(broken).toMatchObject({ state: 'stalled', error: expect.stringContaining('Look there') });
    expect(broken.error).not.toContain('private');
    expect(await now({ state: 'metadata', progress: 0 })).toMatchObject({ state: 'stalled', progress: 0 });
    expect(await now({ state: 'moving', progress: 1 })).toMatchObject({ state: 'processing' });
    const added = Math.floor(torrent.added);
    const done = await now({ state: 'seeding', ratio: 1.5, seeding: 7200 });
    expect(done).toMatchObject({ state: 'completed', path: '/downloads/Geogaddi', sharing: { ratio: 1.5, seconds: 7200 } });
    expect(Math.floor(done.sharing!.addedAt! / 1000)).toBe(added);
    // Stopped by the client's own limit, but complete.
    expect(await now({ state: 'stopped' })).toMatchObject({ state: 'completed' });
  });

  it('removes a torrent with or without its files, and is fine with one that is gone', async () => {
    const { fake, client } = await setup();
    const [one, two] = [makeTorrent('one'), makeTorrent('two')];
    await client.add(one.file, 'one', 'music');
    await client.add(two.file, 'two', 'music');
    await client.cancel(one.hash);
    await client.forget(two.hash);
    expect(fake.state.removed).toEqual([{ hash: one.hash, withFiles: true }, { hash: two.hash, withFiles: false }]);
    await expect(client.cancel(one.hash)).resolves.toBeUndefined();
    await expect(client.forget(two.hash)).resolves.toBeUndefined();
  });

  it('says what is wrong without a secret, and that a broken off add may have worked', async () => {
    const { fake, client } = await setup();
    const { file } = makeTorrent('Geogaddi');
    await client.categories();
    fake.state.refuse = true;
    const refused = await client.add(magnet(HASH), 'x', 'music').catch((error: unknown) => error as Error);
    expect(refused).toMatchObject({ name: 'Error', maybeTaken: false, message: expect.stringContaining('did not take this torrent') });
    fake.state.refuse = false;
    fake.state.stallAdd = true;
    const broken = await client.add(file, 'Geogaddi', 'music').catch((error: unknown) => error as Error);
    expect(broken).toMatchObject({ maybeTaken: true, message: expect.stringContaining('did not respond') });
    expect(await client.sent(client.ticket(file, ''), 'music')).toHaveLength(1);
    fake.state.down = true;
    await expect(client.jobs([HASH])).rejects.toMatchObject({ maybeTaken: false, message: expect.stringContaining('HTTP 500') });
    await expect(make('http://127.0.0.1:9').jobs([HASH])).rejects.toThrow('Could not connect');
    await expect(make(`${fake.url}/other`).categories()).rejects.toThrow();
    await expect(client.add({ kind: 'nzb', content: new Uint8Array() }, 'x', 'music')).rejects.toThrow('only downloads torrents');
  });

  it('does not repeat a wrong login on every poll, but does when someone checks it', async () => {
    const { fake } = await setup();
    const wrong = make(fake.url, { password: `wrong-${kind}` });
    for (let i = 0; i < 4; i++) await expect(wrong.jobs([HASH])).rejects.toThrow('refused the');
    expect(fake.state.logins).toBe(1);
    await expect(wrong.categories()).rejects.toThrow('refused the');
    expect(fake.state.logins).toBe(2);
  });
});

describe('what only one of them does', () => {
  it('qBittorrent: signs in again when the login runs out, and refuses old versions', async () => {
    const fake = await started(startFakeQbittorrent());
    const client = KINDS.qbittorrent.make(`${fake.url}/api/v2`);
    expect(await client.categories()).toEqual(['movies', 'music']);
    // Another object for the same client uses the same login.
    await KINDS.qbittorrent.make(fake.url).jobs([HASH]);
    expect(fake.state.logins).toBe(1);
    fake.state.cookies.clear();
    const { file, hash } = makeTorrent('x');
    expect(await client.add(file, 'x', 'music')).toBe(hash);
    expect(fake.state.logins).toBe(2);
    fake.state.version = '2.6.2';
    await expect(client.categories()).rejects.toThrow('4.3.2 or newer');
    fake.state.banned = true;
    fake.state.cookies.clear();
    await expect(client.categories()).rejects.toThrow('shut Offbeat out');
  });

  it('qBittorrent: gives no path for files that lie loose among others, and follows either id', async () => {
    const fake = await started(startFakeQbittorrent());
    const client = KINDS.qbittorrent.make(fake.url);
    const both = makeTorrent('both', { v2: true });
    expect(await client.add(both.file, 'both', 'music')).toBe(both.hash);
    fake.state.torrents[0]!.hash = both.v2;
    expect(await client.sent(client.ticket(both.file))).toEqual([both.v2]);
    Object.assign(fake.state.torrents[0]!, { state: 'seeding', progress: 1 });
    fake.state.loose = true;
    expect(await client.jobs([both.v2])).toMatchObject([{ state: 'completed', path: null }]);
    fake.state.conflicts = true;
    fake.state.torrents[0]!.hash = both.hash;
    await expect(client.add(both.file, 'both', 'music')).rejects.toThrow('did not take this torrent');
  });

  it('Transmission: takes any category, and a new session id', async () => {
    const fake = await started(startFakeTransmission());
    const client = KINDS.transmission.make(fake.url);
    expect(await client.categories()).toBeNull();
    fake.state.sessionId = 'second';
    expect(await client.jobs([HASH])).toEqual([]);
  });

  it('Deluge: connects its Web UI, and does without labels', async () => {
    const fake = await started(startFakeDeluge());
    fake.state.connected = false;
    const client = KINDS.deluge.make(fake.url);
    expect(await client.categories()).toEqual(['movies', 'music']);
    fake.state.labels = null;
    expect(await client.categories()).toBeNull();
    const { file, hash } = makeTorrent('x');
    expect(await client.add(file, 'x', 'music')).toBe(hash);
    fake.state.old = true;
    Object.assign(fake.state.torrents[0]!, { state: 'seeding', progress: 1, folder: 'D:\\Downloads\\' });
    expect(await client.jobs([hash])).toMatchObject([{ path: 'D:\\Downloads\\x' }]);
    fake.state.connected = false;
    fake.state.hosts = [];
    fake.state.cookies.clear();
    await expect(client.categories()).rejects.toThrow('Connection Manager');
  });

  it('gives no path for a name that leads out of the folder', () => {
    expect(join('/downloads', 'Album')).toBe('/downloads/Album');
    for (const name of ['', '.', '..', '../books', 'a/b', 'a\\b']) expect(join('/downloads', name), name).toBeNull();
  });

  it('finds the API at the address a person would paste', () => {
    expect(normalizeQbittorrentUrl('http://q:8080/')).toBe('http://q:8080');
    expect(normalizeQbittorrentUrl('https://home.test/qbt/api/v2/')).toBe('https://home.test/qbt');
    for (const pasted of ['http://t:9091', 'http://t:9091/transmission/web/', 'http://t:9091/transmission/rpc']) expect(normalizeTransmissionUrl(pasted)).toBe('http://t:9091/transmission');
    expect(normalizeTransmissionUrl('http://t:9091/other/rpc')).toBe('http://t:9091/other');
    expect(normalizeDelugeUrl('http://d:8112/deluge/json')).toBe('http://d:8112/deluge');
  });
});
