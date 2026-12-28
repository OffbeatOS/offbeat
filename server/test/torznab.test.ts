import type { AlbumReleases, IndexerTestResult, IndexersView } from '@offbeat/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { settings } from '../src/db/schema.js';
import { mergePosts } from '../src/finder/merge.js';
import type { IndexerPost } from '../src/indexers/source.js';
import { cleanMagnet, isTorrent } from '../src/indexers/torrent-file.js';
import { ProwlarrClient } from '../src/integrations/prowlarr/client.js';
import { TorznabClient } from '../src/integrations/torznab/client.js';
import { GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { PROWLARR_KEY, prowlarrRelease, startFakeProwlarr } from './fake-prowlarr.js';
import { INFO_HASH, MAGNET, TORRENT, TORZNAB_KEY, startFakeTorznab } from './fake-torznab.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const FLAC = 'Boards of Canada - Geogaddi (2002) FLAC';
const text = (content: Uint8Array) => Buffer.from(content).toString();

async function site() {
  const fake = await startFakeTorznab();
  cleanup.push(() => fake.close());
  return { ...fake, client: new TorznabClient({ name: 'Site', url: fake.url, apiKey: TORZNAB_KEY, categories: [3000] }) };
}

describe('torrents and magnet links', () => {
  it('knows a torrent file from anything else', () => {
    expect(isTorrent(Buffer.from(TORRENT))).toBe(true);
    for (const other of ['', '<html>Log in</html>', 'd8:announce1:xe', '<nzb></nzb>']) expect(isTorrent(Buffer.from(other))).toBe(false);
  });

  it('only takes a magnet link that names a torrent', () => {
    expect(cleanMagnet(` ${MAGNET} `)).toBe(MAGNET);
    expect(cleanMagnet(`magnet:?dn=A B&xt=urn%3Abtih%3A${INFO_HASH.toUpperCase()}`)).toBe(`magnet:?dn=A%20B&xt=urn%3Abtih%3A${INFO_HASH.toUpperCase()}`);
    for (const other of ['', 'https://x', 'magnet:?dn=x', 'magnet:?xt=urn:btih:short', 'magnet:?xt=urn:sha1:x', `${MAGNET}${'x'.repeat(30_000)}`]) expect(cleanMagnet(other)).toBeNull();
  });
});

describe('a Torznab indexer', () => {
  it('reads seeders, size, age, and the torrent\'s hash, and leaves unknown ones unknown', async () => {
    const { client, state } = await site();
    state.results = () => [
      { title: 'R&B <3', seeders: 0, infoHash: INFO_HASH.toUpperCase(), posted: new Date(Date.now() - 49 * 3_600_000) },
      { title: 'B', seeders: null, link: 'magnet' },
    ];
    const [a, b] = await client.search('x');
    expect(a).toMatchObject({ title: 'R&B <3', seeders: 0, infoHash: INFO_HASH, sizeBytes: 60 * 1024 * 1024, ageDays: 2, magnetUrl: null });
    expect(b).toMatchObject({ seeders: null, infoHash: null, magnetUrl: MAGNET });
  });

  it('hands over a .torrent file, or a magnet link, also when an address leads to one', async () => {
    const { client, state } = await site();
    state.results = () => [{ title: 'file' }, { title: 'magnet', link: 'magnet' }, { title: 'both', link: 'both' }];
    const [file, magnet, both] = await client.search('x');
    const got = await client.file(file!);
    expect(got.kind === 'torrent' && text(got.content)).toBe(TORRENT);
    expect(await client.file(magnet!)).toEqual({ kind: 'magnet', uri: MAGNET });
    expect(state.downloads).toEqual(['file']);
    state.redirect = MAGNET;
    expect(await client.file(file!)).toEqual({ kind: 'magnet', uri: MAGNET });
    // The site does not hand over the file, but there is a magnet link too.
    state.redirect = null;
    state.file = 500;
    expect(await client.file(both!)).toEqual({ kind: 'magnet', uri: MAGNET });
  });

  it('refuses what is no torrent, and never names an address, key, or magnet link', async () => {
    const { client, state, close } = await site();
    state.results = () => [{ title: 'x' }];
    const [post] = await client.search('x');
    const failure = async () => ((await client.file(post!).catch((e: Error) => e)) as Error).message;
    state.file = '<html>Log in</html>';
    expect(await failure()).toBe('Site did not send a torrent for this release. Choose another.');
    state.redirect = 'magnet:?dn=nothing';
    expect(await failure()).toBe('Site did not send a torrent for this release. Choose another.');
    state.redirect = 'http://169.254.169.254/latest';
    expect(await failure()).toBe('Site gave a download address Offbeat cannot use');
    state.redirect = 'file:///etc/passwd';
    expect(await failure()).toBe('Site gave a download address Offbeat cannot use');
    state.redirect = `/dl/site/?jackett_apikey=${TORZNAB_KEY}`;
    expect(await failure()).toBe('Site keeps sending this download to another address');
    expect((await client.file({ downloadUrl: null }).catch((e: Error) => e)) as Error).toMatchObject({ message: 'Site gave no download for this release' });
    state.results = () => `<error code="900" description="Failed at ${MAGNET} with ${TORZNAB_KEY}"/>`;
    await expect(client.search('x')).rejects.toThrow('Site refused this search: Failed at (address) with (key)');
    await close();
    const error = (await client.file(post!).catch((e: Error) => e)) as Error;
    expect(String(error.stack) + JSON.stringify(error)).not.toMatch(/torzkey|apikey|SECRET/);
  });
});

describe('torrents through Prowlarr', () => {
  it('hands over the file, or the magnet link Prowlarr leads to', async () => {
    const fake = await startFakeProwlarr();
    cleanup.push(() => fake.close());
    const client = new ProwlarrClient({ url: fake.url, apiKey: PROWLARR_KEY });
    const { downloadUrl } = prowlarrRelease('x');
    fake.state.nzb = TORRENT;
    const got = await client.file({ protocol: 'torrent', downloadUrl });
    expect(got.kind === 'torrent' && text(got.content)).toBe(TORRENT);
    await expect(client.file({ protocol: 'usenet', downloadUrl })).rejects.toThrow('did not send an NZB file');
    fake.state.redirect = MAGNET;
    expect(await client.file({ protocol: 'torrent', downloadUrl: null, magnetUrl: downloadUrl })).toEqual({ kind: 'magnet', uri: MAGNET });
    await expect(client.file({ protocol: 'usenet', downloadUrl })).rejects.toThrow('did not send an NZB file');
    fake.state.redirect = 'http://169.254.169.254/';
    await expect(client.file({ protocol: 'usenet', downloadUrl })).rejects.toThrow('an address Offbeat cannot use');
    expect(await client.file({ protocol: 'torrent', downloadUrl: null, magnetUrl: MAGNET })).toEqual({ kind: 'magnet', uri: MAGNET });
  });
});

describe('the same torrent on several indexers', () => {
  const post = (over: Partial<IndexerPost>): IndexerPost => ({
    source: 'a', indexerKey: 'a', indexer: 'A', priority: 25, guid: 'a', title: FLAC, protocol: 'torrent', sizeBytes: 1, postedAt: 1, ageDays: 1, seeders: 3, downloadUrl: null, ...over,
  });
  it('is shown once when its hash says so, from where it is shared', () => {
    const groups = mergePosts([
      post({ infoHash: 'x', seeders: 0, priority: 1 }),
      post({ indexerKey: 'b', guid: 'b', indexer: 'B', infoHash: 'x' }),
      post({ indexerKey: 'c', guid: 'c', indexer: 'C' }),
    ]);
    expect(groups.map((g) => g.map((p) => p.indexer))).toEqual([['B', 'A'], ['C']]);
  });

  it('is compared quickly, whatever an indexer calls it', () => {
    const started = Date.now();
    mergePosts([post({ guid: `${'?'.repeat(200_000)}x` }), post({ indexerKey: 'b', guid: 'b' })]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('Torznab in the settings', () => {
  async function setup() {
    const app = await acquisitionApp(cleanup, { connect: false });
    const fake = await site();
    const body = (over: object = {}) => ({ kind: 'torznab', name: 'Site', url: `${fake.url}/`, apiKey: TORZNAB_KEY, categories: [3000], enabled: true, priority: 25, ...over });
    return { ...app, fake, body };
  }

  it('is tested, checked, and saved without showing the key, and keeps its kind', async () => {
    const { call, fake, body, db } = await setup();
    const tested = await call('POST', '/settings/indexers/test', body());
    expect(tested.json<IndexerTestResult>()).toEqual({
      hasPosts: false,
      categories: [{ id: 3000, name: 'Audio' }, { id: 3040, name: 'Audio/Lossless' }, { id: 100031, name: 'Vinyl rips (music)' }],
    });
    const wrong = await call('POST', '/settings/indexers', body({ apiKey: 'wrong' }));
    expect([wrong.statusCode, wrong.json<{ message: string }>().message]).toEqual([422, 'Site rejected the API key: Invalid API Key']);
    const added = await call('POST', '/settings/indexers', body());
    expect(added.statusCode).toBe(201);
    expect(added.body).not.toContain(TORZNAB_KEY);
    const [indexer] = added.json<IndexersView>().indexers;
    expect(indexer).toMatchObject({ kind: 'torznab', url: fake.url, keyEnding: 'zkey' });
    const changed = await call('PUT', `/settings/indexers/${indexer!.id}`, { ...body({ name: 'Renamed' }), kind: 'newznab', apiKey: undefined });
    expect(changed.json<IndexersView>().indexers).toMatchObject([{ kind: 'torznab', name: 'Renamed', keyEnding: 'zkey' }]);
    expect(db.select().from(settings).all().find((r) => r.key === 'indexers')!.value).not.toContain('torznab');
  });

  it('works without a key where none is needed, but Newznab always needs one', async () => {
    const { call, fake, body } = await setup();
    fake.state.open = true;
    expect((await call('POST', '/settings/indexers', body({ kind: undefined, apiKey: undefined }))).statusCode).toBe(422);
    const added = await call('POST', '/settings/indexers', body({ apiKey: undefined }));
    expect(added.json<IndexersView>().indexers).toMatchObject([{ keyEnding: '' }]);
  });

  it('is searched beside the others, and nothing private reaches the browser', async () => {
    const { call, fake, body } = await setup();
    await call('POST', '/settings/indexers', body());
    fake.state.results = () => [{ title: FLAC, link: 'both', infoHash: INFO_HASH }];
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    expect(res.json<AlbumReleases>().releases).toMatchObject([{ title: FLAC, indexer: 'Site', protocol: 'torrent', seeders: 12, accepted: true }]);
    expect(res.body).not.toMatch(/magnet|http|SECRET|PASSKEY|apikey|0123456789abcdef/i);
  });
});
