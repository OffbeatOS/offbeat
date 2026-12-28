import type { AlbumReleases, FoundRelease, ReleaseQuality, ReleaseRulesView } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums } from '../src/db/schema.js';
import type { DownloadClient } from '../src/downloads/client.js';
import type { ConnectedClient } from '../src/downloads/clients.js';
import type { ReleaseFile } from '../src/downloads/release-file.js';
import { Finder } from '../src/finder/finder.js';
import { type PickRules, type Takes, picker } from '../src/music/pick.js';
import { searchNote } from '../src/music/search-note.js';
import { GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';
import { INFO_HASH, MAGNET, TORRENT, TORZNAB_KEY, startFakeTorznab } from './fake-torznab.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 10);
const QUALITIES: ReleaseQuality[] = ['lossless', 'lossless-hires', 'mp3-320'];
const release = (id: string, over: Partial<FoundRelease> = {}): FoundRelease => ({
  id, title: `Artist - Album ${id}`, indexer: 'Alpha', protocol: 'usenet', sizeBytes: 1, ageDays: 10, postedAt: new Date(NOW - 240 * HOUR).toISOString(),
  seeders: null, quality: 'lossless', confidence: 95, accepted: true, reasons: [], ...over,
});
const torrent = (id: string, over: Partial<FoundRelease> = {}) => release(id, { protocol: 'torrent', seeders: 10, ...over });
const rulesWith = (takes?: Partial<Takes>, over: Partial<PickRules> = {}): PickRules => ({
  qualities: QUALITIES, upgradeUntil: 'lossless', missing: true, blocked: new Set(),
  ...(takes ? { takes: { downloadable: ['usenet', 'torrent'], preferred: 'usenet', delayHours: 0, minSeeders: 1, now: NOW, ...takes } } : {}),
  ...over,
});
const pick = (releases: FoundRelease[], takes?: Partial<Takes>) => picker(rulesWith(takes))(releases, null)?.id ?? null;

describe('choosing among Usenet and torrents', () => {
  it('takes the preferred kind first, but a better quality before that', () => {
    const both = [torrent('t', { confidence: 100 }), release('u')];
    expect(pick(both, {})).toBe('u');
    expect(pick(both, { preferred: 'torrent' })).toBe('t');
    expect(pick([torrent('t'), release('u', { quality: 'mp3-320' })], {})).toBe('t');
  });

  it('takes only what there is a client for', () => {
    const both = [torrent('t'), release('u')];
    expect(pick([torrent('t')])).toBeNull();
    expect(pick(both, { downloadable: ['torrent'] })).toBe('t');
    expect(pick([release('u')], { downloadable: ['torrent'] })).toBeNull();
  });

  it('never takes a dead torrent, one with too few seeders, or one whose seeders are unknown', () => {
    for (const minSeeders of [0, 1]) {
      expect(pick([torrent('t', { seeders: 0 })], { minSeeders })).toBeNull();
      expect(pick([torrent('t', { seeders: null })], { minSeeders })).toBeNull();
    }
    expect(pick([torrent('t', { seeders: 4 })], { minSeeders: 5 })).toBeNull();
    expect(pick([torrent('few', { seeders: 5 }), torrent('many', { seeders: 50, ageDays: 900 })], { minSeeders: 5 })).toBe('many');
  });

  it('lets the other kind wait, unless nothing of the preferred kind could be downloaded', () => {
    const fresh = torrent('t', { postedAt: new Date(NOW - 5 * HOUR).toISOString() });
    expect(pick([fresh], { delayHours: 6 })).toBeNull();
    expect(pick([fresh], { delayHours: 5 })).toBe('t');
    expect(pick([fresh], { delayHours: 6, downloadable: ['torrent'] })).toBe('t');
    expect(pick([fresh], { delayHours: 6, preferred: 'torrent' })).toBe('t');
    expect(pick([torrent('t', { postedAt: null })], { delayHours: 6 })).toBe('t');
    expect(pick([torrent('t', { postedAt: '2099-01-01T00:00:00Z' })], { delayHours: 6 })).toBe('t');
  });

  it('says why nothing was taken', () => {
    const note = (found: FoundRelease[], takes: Partial<Takes>) => searchNote({ releases: found, rules: rulesWith(takes), current: null, refusals: [] });
    expect(note([torrent('t', { seeders: 2 })], { minSeeders: 3 })).toBe('Found only as torrents that too few people share.');
    expect(note([release('u')], { downloadable: ['torrent'] })).toBe('Found only on Usenet, and no Usenet download client is connected.');
    const now = new Date(NOW).toISOString();
    expect(note([torrent('t', { postedAt: now })], { delayHours: 24 })).toBe('Found as a torrent. Offbeat gives a Usenet release 24 hours to appear first.');
    expect(note([release('u', { postedAt: now })], { delayHours: 1, preferred: 'torrent' })).toBe('Found on Usenet. Offbeat gives a torrent an hour to appear first.');
  });
});

/** How Offbeat chose before it knew torrents and rules. Kept here to compare with. */
function pickedBefore(releases: FoundRelease[], { qualities, blocked, failedTitles }: PickRules, current: ReleaseQuality | null, missing: boolean) {
  const rank = (q: ReleaseQuality) => (qualities.includes(q) ? qualities.indexOf(q) : qualities.length);
  if (current !== null && !missing && rank(current) <= 0) return null;
  const have = current === null ? Infinity : rank(current) + (missing ? 1 : 0);
  const failed = (r: FoundRelease) => Number(failedTitles?.has(r.title) ?? false);
  return (
    releases
      .filter((r) => r.accepted && r.confidence >= 80 && r.protocol === 'usenet' && qualities.includes(r.quality) && rank(r.quality) < have && !blocked.has(r.id))
      .sort((a, b) => rank(a.quality) - rank(b.quality) || failed(a) - failed(b) || b.confidence - a.confidence || (a.ageDays ?? Infinity) - (b.ageDays ?? Infinity) || 0)[0]?.id ?? null
  );
}

describe('for someone who only uses Usenet', () => {
  it('picks exactly what it always did, whatever is found', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const any = <T>(...options: T[]) => options[random(options.length)]!;
    for (let round = 0; round < 3000; round++) {
      const found = Array.from({ length: random(8) }, (_, i) => {
        const kind = any('usenet', 'usenet', 'torrent') as FoundRelease['protocol'];
        return release(String(i), {
          protocol: kind, seeders: kind === 'torrent' ? any(0, 3, 90, null) : null, title: any('A', 'B', 'C'), quality: any('lossless', 'lossless-hires', 'mp3-320', 'lossy'),
          confidence: any(70, 80, 90, 100), accepted: any(true, true, true, false), ageDays: any(0, 5, 500, null), postedAt: any(null, new Date(NOW).toISOString()),
        });
      });
      const current = any<ReleaseQuality | null>(null, 'mp3-320', 'lossless', 'lossy');
      const missing = current === null || any(true, false);
      const over = { missing, blocked: new Set([String(random(8))]), failedTitles: new Set([any('A', 'none')]) };
      for (const takes of [undefined, { downloadable: ['usenet' as const] }]) {
        const rules = rulesWith(takes, over);
        expect(picker(rules)(found, current)?.id ?? null).toBe(pickedBefore(found, rules, current, missing));
      }
    }
  });
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const FLAC = 'Boards of Canada - Geogaddi (2002) FLAC';

describe('torrents from search to download', () => {
  /** The app with a torrent site, and a torrent client that keeps what it is given. */
  async function setup({ usenet = false } = {}) {
    const app = await acquisitionApp(cleanup, { connect: false });
    if (usenet) await app.connectSab();
    const site = await startFakeTorznab();
    cleanup.push(() => site.close());
    const taken: ReleaseFile[] = [];
    const client: DownloadClient = {
      protocol: 'torrent', categories: async () => ['music'], ticket: () => 'ticket', sent: async () => [], add: async (file) => `job-${taken.push(file)}`, jobs: async () => [], cancel: async () => undefined, forget: async () => undefined,
    };
    const connected: ConnectedClient = { id: 'torrents', name: 'Torrents', category: 'music', pathMap: null, torrents: null, client };
    const clients = app.app.downloadClients;
    const ready = clients.ready.bind(clients);
    const connectTorrents = () => (clients.ready = (protocol) => (protocol === 'torrent' ? [connected] : ready(protocol)));
    const body = { kind: 'torznab', name: 'Site', url: site.url, apiKey: TORZNAB_KEY, categories: [3000], enabled: true, priority: 25 };
    expect((await app.call('POST', '/settings/indexers', body)).statusCode).toBe(201);
    const rules = async (change: object) => (await app.call('PUT', '/settings/release-rules', change)).json<ReleaseRulesView>();
    const album = () => app.db.select().from(musicAlbums).where(eq(musicAlbums.mbid, GEOGADDI)).get()!;
    return { ...app, site: site.state, taken, connectTorrents, rules, album };
  }

  it('shows torrents without a client for them, but does not download one', async () => {
    const { find, download, site, app } = await setup({ usenet: true });
    site.results = () => [{ title: FLAC }];
    const { releases, downloadable, canDownload } = await find();
    expect([downloadable, canDownload]).toEqual([['usenet'], true]);
    const res = await download(releases[0]!.id);
    expect([res.statusCode, res.json<{ message: string }>().message]).toEqual([422, 'This is a torrent. Connect a torrent client in Settings, Integrations to download it.']);
    expect(site.downloads).toEqual([]);
    expect(app.finder.downloadable()).toEqual(['usenet']);
  });

  it('sends the torrent somebody chose, also a dead one, and the best live one by itself', async () => {
    const { app, db, call, site, taken, connectTorrents, download } = await setup();
    expect(app.acquisition.ready()).toBe(false);
    connectTorrents();
    expect(app.acquisition.ready()).toBe(true);
    site.results = () => [{ title: FLAC, seeders: 0 }, { title: 'Boards of Canada - Geogaddi (2002) MP3 320', link: 'magnet' }];
    const { id } = seedAlbum(db, GEOGADDI);
    app.acquisition.search([id]);
    await app.acquisition.idle();
    expect(taken).toEqual([{ kind: 'magnet', uri: MAGNET }]);
    expect(db.select().from(downloads).get()).toMatchObject({ protocol: 'torrent', clientId: 'torrents', quality: 'mp3-320', automatic: true });
    db.delete(downloads).run();
    const res = await call('GET', `/albums/${GEOGADDI}/releases`);
    const dead = res.json<AlbumReleases>().releases.find((r) => r.seeders === 0)!;
    expect(dead).toMatchObject({ accepted: false, reasons: ['No one is sharing it (0 seeders)'] });
    expect((await download(dead.id)).statusCode).toBe(202);
    expect(taken[1]!.kind === 'torrent' && Buffer.from(taken[1]!.content).toString()).toBe(TORRENT);
  });

  it('are found by the check for new posts, again and again until enough people share them', async () => {
    const { app, db, site, taken, connectTorrents } = await setup();
    connectTorrents();
    seedAlbum(db, GEOGADDI, { searchedAt: new Date() });
    let seeders = 0;
    site.results = () => [{ title: FLAC, seeders, infoHash: INFO_HASH }];
    await app.newPosts.check();
    expect(taken).toEqual([]);
    seeders = 2;
    await app.newPosts.check();
    expect(taken).toHaveLength(1);
  });

  it('wait for a Usenet release when asked to, and are searched for again when that time is over', async () => {
    const { app, db, site, sab, taken, connectTorrents, rules, album } = await setup({ usenet: true });
    connectTorrents();
    expect(await rules({ delayHours: 12 })).toMatchObject({ preferred: 'usenet', delayHours: 12, minSeeders: 1, downloadable: ['usenet', 'torrent'] });
    const { id } = seedAlbum(db, GEOGADDI, { searchedAt: new Date(), addedAt: new Date(Date.now() - 90 * 24 * HOUR) });
    const posted = new Date(Date.now() - 2 * HOUR);
    site.results = () => [{ title: FLAC, posted }];
    await app.newPosts.check();
    expect(taken).toEqual([]);
    expect(app.acquisition.due(Date.now() + 9 * HOUR)).toEqual([]);
    expect(app.acquisition.due(Date.now() + 11 * HOUR).map((a) => a.id)).toEqual([id]);
    // Somebody who asks gets it at once.
    app.acquisition.search([id]);
    await app.acquisition.idle();
    expect(taken).toHaveLength(1);
    expect(sab.state.jobs).toEqual([]);
    expect(album().searchNote).toBeNull();
    db.delete(downloads).run();
    db.update(musicAlbums).set({ searchedAt: new Date() }).run();
    expect(app.acquisition.due(Date.now() + 11 * HOUR)).toEqual([]);
  });
});

describe('the options', () => {
  it('start as Usenet only knows them, take a change to some, and refuse nonsense', async () => {
    const { call } = await acquisitionApp(cleanup);
    expect((await call('GET', '/settings/release-rules')).json()).toMatchObject({ preferred: 'usenet', delayHours: 0, minSeeders: 1, downloadable: ['usenet'] });
    expect((await call('PUT', '/settings/release-rules', { minSeeders: 5 })).json()).toMatchObject({ minSeeders: 5, delayHours: 0 });
    for (const bad of [{ minSeeders: 0 }, { delayHours: 169 }, { delayHours: 1.5 }, { preferred: 'ftp' }]) expect((await call('PUT', '/settings/release-rules', bad)).statusCode).toBe(400);
  });
});

describe('searching with only some kinds of client', () => {
  const found = async (downloadable: ('usenet' | 'torrent')[]) => {
    const post = (title: string, protocol: 'usenet' | 'torrent') => ({
      source: 's', indexerKey: 'i', indexer: 'I', priority: 1, guid: `${title}${protocol}`, title, protocol,
      sizeBytes: 300e6, postedAt: NOW, ageDays: 1, seeders: protocol === 'torrent' ? 9 : null, downloadUrl: null,
    });
    const asked: string[] = [];
    const indexers = {
      connected: () => true,
      // The first spelling only turns up a torrent, the next one the Usenet post.
      search: (query: string) => {
        asked.push(query);
        return Promise.resolve([{ source: { key: 's' }, posts: [post('Sigur Ros - Takk FLAC', asked.length === 1 ? 'torrent' : 'usenet')] }]);
      },
    };
    const musicbrainz = {
      releaseGroup: () => Promise.resolve({ title: 'Takk...', 'first-release-date': '2005', 'artist-credit': [{ name: 'Sigur Rós', artist: { id: 'a', name: 'Sigur Rós' } }] }),
      artistAliases: () => Promise.resolve([]),
      tracks: () => Promise.resolve([]),
    };
    const finder = new Finder(indexers as never, () => downloadable, musicbrainz as never, () => ({ rules: [], minScore: null }));
    return { ...(await finder.releases('x')), asked };
  };

  it('goes on past a match there is no client for, and stops at one there is', async () => {
    const usenet = await found(['usenet']);
    expect(usenet.asked.length).toBeGreaterThan(1);
    expect(usenet.releases.map((r) => r.protocol).sort()).toEqual(['torrent', 'usenet']);
    expect((await found(['usenet', 'torrent'])).asked).toHaveLength(1);
    // Without any client this is only a look around, which should not spend more searches.
    expect((await found([])).asked).toHaveLength(1);
  });
});
