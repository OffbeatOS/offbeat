import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, musicbrainzCache } from '../src/db/schema.js';
import { DeezerClient } from '../src/integrations/deezer/client.js';
import { MusicBrainzClient, MusicBrainzError, MusicBrainzNotFound } from '../src/integrations/musicbrainz/client.js';
import { WikipediaClient } from '../src/integrations/wikipedia/client.js';
import { ArtistInfo } from '../src/library/artist-info.js';
import { plainTitle } from '../src/music/identify.js';
import { MusicMetadata, type MusicMetadataOptions } from '../src/music/metadata.js';
import { type CatalogArtist, type CatalogTrack, type FakeCatalog, WORLD, editionsOf, startFakeCatalog, track } from './fake-catalog.js';
import { addToLibrary } from './library-fixture.js';

const silentLog = { debug() {}, info() {}, warn() {} } as unknown as FastifyBaseLogger;
const DAY = 24 * 60 * 60 * 1000;
const BOC = WORLD[0]!;
const [CHILDREN, GEOGADDI] = [BOC.albums[0]!, BOC.albums[1]!];

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function setup(world: CatalogArtist[] = structuredClone(WORLD), options: MusicMetadataOptions = {}) {
  const fake: FakeCatalog = await startFakeCatalog({ world });
  const db = openDatabase(':memory:');
  const musicbrainz = new MusicBrainzClient(db, silentLog, fake.musicbrainzUrl, 0);
  const info = new ArtistInfo(db, new DeezerClient(fake.deezerUrl), new WikipediaClient(fake.wikipediaUrl, fake.wikidataUrl), silentLog);
  const metadata = new MusicMetadata(db, musicbrainz, info, silentLog, options);
  cleanup.push(() => fake.close(), () => metadata.stop());
  const albums = () => db.select().from(musicAlbums).all();
  const artist = (mbid = BOC.mbid) => db.select().from(musicArtists).where(eq(musicArtists.mbid, mbid)).get()!;
  const age = (days: number) => db.update(musicArtists).set({ refreshedAt: new Date(Date.now() - days * DAY) }).run();
  return { world, fake, db, musicbrainz, metadata, albums, artist, age };
}

const album = (mbid: string, title: string, extra: Partial<CatalogArtist['albums'][number]> = {}) => ({
  mbid,
  title,
  type: 'Album',
  date: '2001-01-01',
  tracks: [track(mbid, 1, 'One', 60)],
  ...extra,
});

describe('ensureArtist', () => {
  it('stores the artist with every release group, a photo, and a biography', async () => {
    const { metadata, albums, artist } = await setup();
    const row = await metadata.ensureArtist(BOC.mbid, 'all', { interactive: true });
    expect(row).toMatchObject({
      name: 'Boards of Canada',
      genres: JSON.stringify(['IDM', 'Electronic']),
      monitored: true,
      monitorNew: true,
      overview: 'Boards of Canada biography',
      imageUrl: 'https://cdn-images.dzcdn.net/images/artist/1/500x500.jpg',
    });
    expect(artist()).toEqual(row);
    expect(albums().map((a) => [a.title, a.type, a.monitored])).toEqual([
      ['Music Has the Right to Children', 'Album', true],
      ['Geogaddi', 'Album', true],
      ['In a Beautiful Place Out in the Country', 'EP', true],
    ]);
  });

  it('returns an artist it has unchanged, and shares the work of overlapping calls', async () => {
    const { metadata, fake } = await setup();
    const [a, b] = await Promise.all([metadata.ensureArtist(BOC.mbid, 'none'), metadata.ensureArtist(BOC.mbid, 'none')]);
    expect(a.id).toBe(b.id);
    expect(fake.hits.filter((h) => h.startsWith('mb/artist/'))).toHaveLength(1);
    expect(await metadata.ensureArtist(BOC.mbid, 'all')).toMatchObject({ id: a.id, monitored: false });
  });

  it('pages through a long discography, monitors the usual types only, and leaves out others\' albums', async () => {
    const mbid = '55555555-0000-4000-8000-000000000000';
    const id = (n: number) => `55555555-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const many = Array.from({ length: 130 }, (_, i) => album(id(i + 1), `Single ${i + 1}`, { type: 'Single' }));
    const world: CatalogArtist[] = [
      {
        mbid,
        name: 'Prolific',
        albums: [
          ...many,
          album(id(201), 'Studio'),
          album(id(202), 'Live', { secondaryTypes: ['Live'] }),
          album(id(203), 'Someone Else', { creditedTo: { mbid: BOC.mbid, name: 'Boards of Canada' } }),
        ],
      },
    ];
    const { metadata, albums } = await setup(world);
    await metadata.ensureArtist(mbid, 'all');
    expect(albums()).toHaveLength(132);
    expect(albums().filter((a) => a.monitored).map((a) => a.title)).toEqual(['Studio']);
  });

  it('gives no discography to stand-ins like Various Artists', async () => {
    const various = '89ad4ac3-39f7-470e-963a-56509c546377';
    const { metadata, albums, fake } = await setup([{ mbid: various, name: 'Various Artists', albums: [album('66666666-0000-4000-8000-000000000001', 'Hits', { secondaryTypes: ['Compilation'] })] }]);
    await metadata.ensureArtist(various, 'none');
    expect(albums()).toEqual([]);
    expect(fake.hits.some((h) => h.startsWith('mb/release-group'))).toBe(false);
    // But one album of theirs can be there.
    await metadata.ensureAlbum('66666666-0000-4000-8000-000000000001');
    expect(albums().map((a) => a.title)).toEqual(['Hits']);
  });

  it('stores nothing when MusicBrainz fails, and works on the next try', async () => {
    const { metadata, db, fake } = await setup();
    fake.down.musicbrainz = true;
    await expect(metadata.ensureArtist(BOC.mbid, 'all')).rejects.toThrow(/MusicBrainz/);
    expect(db.select().from(musicArtists).all()).toEqual([]);
    fake.down.musicbrainz = false;
    expect(await metadata.ensureArtist(BOC.mbid, 'all')).toMatchObject({ name: 'Boards of Canada' });
  });
});

describe('ensureAlbum and useRelease', () => {
  it('adds the artist monitoring nothing, and loads the track list once', async () => {
    const { metadata, fake, artist, albums } = await setup();
    const { album: row, tracks } = await metadata.ensureAlbum(GEOGADDI.mbid);
    expect(row).toMatchObject({ title: 'Geogaddi', monitored: false, releaseMbid: editionsOf(GEOGADDI)[0]!.mbid });
    expect(tracks.map((t) => [t.medium, t.position, t.number, t.title, t.durationMs, t.recordingMbid])).toEqual(
      GEOGADDI.tracks.map((t, i) => [1, i + 1, String(i + 1), t.title, t.durationMs, t.recordingMbid]),
    );
    expect(artist().monitored).toBe(false);
    expect(albums()).toHaveLength(3);
    const before = fake.hits.length;
    expect((await metadata.ensureAlbum(GEOGADDI.mbid)).tracks).toEqual(tracks);
    expect(fake.hits).toHaveLength(before);
  });

  it('uses the edition most releases agree on, and keeps files with their tracks when another is chosen', async () => {
    const world = structuredClone(WORLD);
    const target = world[0]!.albums[0]!;
    const [one, two, three] = target.tracks as [CatalogTrack, CatalogTrack, CatalogTrack];
    const bonus = track(target.mbid, 9, 'Bonus', 100);
    // On the deluxe edition the third track is another recording, and the first two swapped places.
    const remixed = { ...three, recordingMbid: bonus.recordingMbid.replace(/9$/, '8') };
    const edition = (n: number) => `11111111-000e-4000-8000-00000000010${n}`;
    target.editions = [
      { mbid: edition(1), date: '1998-01-01', status: 'Bootleg' },
      { mbid: edition(2), date: '1998-04-01', format: '12" Vinyl', discs: [[one], [two, three]] },
      { mbid: edition(3), date: '2013-01-01', discs: [[two, one, remixed], [bonus]] },
      { mbid: edition(4), date: '1998-04-20' },
      { mbid: edition(5), date: '1999-01-01', format: 'Digital Media' },
    ];
    const { db, metadata } = await setup(world);
    const { album: row, tracks: before } = await metadata.ensureAlbum(target.mbid);
    expect(row.releaseMbid).toBe(edition(4));

    const files = before.map((t) => {
      const values = { albumId: row.id, artistId: row.artistId, path: `/music/${t.title}.flac`, size: 1, modifiedAt: 1, quality: 'lossless' as const };
      const { id } = db.insert(musicFiles).values(values).returning().get();
      db.update(musicTracks).set({ fileId: id }).where(eq(musicTracks.id, t.id)).run();
      return id;
    });
    const tracks = await metadata.useRelease(row.id, edition(3));
    expect(tracks.map((t) => [t.medium, t.position, t.title, t.fileId])).toEqual([
      [1, 1, two.title, files[1]],
      [1, 2, one.title, files[0]],
      [1, 3, three.title, files[2]],
      [2, 1, 'Bonus', null],
    ]);
    await expect(metadata.useRelease(row.id, editionsOf(GEOGADDI)[0]!.mbid)).rejects.toThrow(/another album/);
  });
});

describe('editions', () => {
  it('lists every edition with its tracks in one cached request, official ones first', async () => {
    const world = structuredClone(WORLD);
    const target = world[0]!.albums[1]!;
    const bonus = track(target.mbid, 9, 'Bonus', 100);
    const edition = (n: number) => `11111111-000e-4000-8000-00000000020${n}`;
    target.editions = [
      { mbid: edition(1), date: '2001-01-01', status: 'Bootleg' },
      { mbid: edition(2), date: '2013-01-01', discs: [target.tracks, [bonus]] },
      { mbid: edition(3), date: '2002-02-18' },
      { mbid: edition(4), date: '2000-01-01', discs: [[]] },
    ];
    const { metadata, fake } = await setup(world);
    const editions = await metadata.editions(target.mbid);
    expect(editions.map((e) => [e.releaseMbid, e.tracks.length])).toEqual([[edition(3), 3], [edition(2), 4], [edition(1), 3]]);
    expect(editions[1]!.tracks[3]).toEqual({ title: 'Bonus', medium: 2, position: 1, durationMs: 100_000, recordingMbid: bonus.recordingMbid });
    expect(fake.hits).toHaveLength(1);
    expect(await metadata.editions(target.mbid)).toEqual(editions);
    expect(fake.hits).toHaveLength(1);
  });
});

describe('what MusicBrainz does not have', () => {
  const unknown = '00000000-0000-4000-8000-000000000999';

  it('is told apart from MusicBrainz being down', async () => {
    const { metadata, db, fake } = await setup();
    const asks = [
      () => metadata.ensureArtist(unknown, 'none'),
      () => metadata.ensureAlbum(unknown),
      () => metadata.editions(unknown),
    ];
    for (const ask of asks) await expect(ask()).rejects.toBeInstanceOf(MusicBrainzNotFound);
    expect(db.select().from(musicArtists).all()).toEqual([]);
    fake.down.musicbrainz = true;
    for (const ask of [...asks, () => metadata.identify({ artist: 'Bibio', album: 'Ambivalence Avenue' })]) {
      const error = await ask().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MusicBrainzError);
      expect(error).not.toBeInstanceOf(MusicBrainzNotFound);
    }
  });
});

describe('identify', () => {
  it('finds an album from tags, however they are written', async () => {
    const { metadata } = await setup();
    const [best] = await metadata.identify({ artist: 'boards of canada', album: 'Geogaddi (Deluxe Edition) [2013 Remaster]', year: 2002, trackCount: 3 });
    expect(best).toMatchObject({ releaseGroupMbid: GEOGADDI.mbid });
    expect(best!.score).toBeGreaterThanOrEqual(90);
    // A reissue's year costs little.
    expect((await metadata.identify({ artist: 'Boards of Canada', album: 'Geogaddi', year: 2013 }))[0]!.score).toBeGreaterThanOrEqual(85);
  });

  it('is never sure of a name that is only similar, or of a live or remix album', async () => {
    const { metadata } = await setup();
    for (const name of ['Geogaddi Live', 'Geogaddi (Live)', 'Geogaddi (Live Deluxe Edition)', 'Geogaddi [Remixes]', 'Geogaddi Volume 2']) {
      const [best] = await metadata.identify({ artist: 'Boards of Canada', album: name, year: 2002, trackCount: 3 });
      expect(best?.score ?? 0, name).toBeLessThan(80);
    }
    const [other] = await metadata.identify({ artist: 'Boards of Canada Tribute', album: 'Geogaddi', year: 2002 });
    expect(other?.score ?? 0).toBeLessThan(80);
  });

  it('does not guess', async () => {
    const { metadata } = await setup();
    expect(await metadata.identify({ artist: 'Somebody Else', album: 'Geogaddi' })).toEqual([]);
    expect(await metadata.identify({ artist: '', album: 'Geogaddi' })).toEqual([]);
  });

  it('tells albums with the same title apart by year and track count', async () => {
    const make = (n: number, date: string, count: number) => {
      const mbid = `77777777-0000-4000-8000-00000000000${n}`;
      return album(mbid, 'Weezer', { date, tracks: Array.from({ length: count }, (_, i) => track(mbid, i + 1, `T${i}`, 60)) });
    };
    const { metadata } = await setup([
      { mbid: '77777777-0000-4000-8000-000000000000', name: 'Weezer', albums: [make(1, '1994-05-10', 10), make(2, '2001-05-15', 11), make(3, '2008-06-03', 14)] },
    ]);
    const ask = async (hint: { year?: number; trackCount?: number }) => {
      const found = await metadata.identify({ artist: 'Weezer', album: 'Weezer', ...hint });
      expect(found.slice(1).every((f) => f.score < 80)).toBe(true);
      expect(found.every((f) => f.score >= 0 && f.score <= 100)).toBe(true);
      return { id: found[0]!.releaseGroupMbid.at(-1), sure: found[0]!.score >= 80 };
    };
    expect(await ask({ year: 2001 })).toEqual({ id: '2', sure: true });
    expect(await ask({ trackCount: 14 })).toEqual({ id: '3', sure: true });
    // Nothing to tell them apart, or a year and a track count that disagree.
    expect((await ask({})).sure).toBe(false);
    expect((await ask({ year: 1999 })).sure).toBe(false);
    expect((await ask({ year: 1994, trackCount: 14 })).sure).toBe(false);
  });

  it('tells an album from the single of its title track', async () => {
    const make = (n: number, type: string, count: number) => {
      const mbid = `88888888-0000-4000-8000-00000000000${n}`;
      return album(mbid, 'Title', { type, tracks: Array.from({ length: count }, (_, i) => track(mbid, i + 1, `T${i}`, 60)) });
    };
    const { metadata } = await setup([{ mbid: '88888888-0000-4000-8000-000000000000', name: 'Band', albums: [make(1, 'Single', 2), make(2, 'Album', 10)] }]);
    const best = async (trackCount?: number) => (await metadata.identify({ artist: 'Band', album: 'Title', year: 2001, trackCount }))[0]!;
    expect((await best()).releaseGroupMbid).toMatch(/2$/);
    // Eight files are most of the album, and more than the single has.
    for (const [count, id] of [[10, /2$/], [8, /2$/], [2, /1$/]] as const) {
      const found = await best(count);
      expect(found.releaseGroupMbid).toMatch(id);
      expect(found.score).toBeGreaterThanOrEqual(80);
    }
  });

  it.each([
    ['Album (Deluxe Edition)', 'Album'],
    ['Album [2011 Remaster] CD 2', 'Album'],
    ['Album - 2011 Remastered', 'Album'],
    ['Songs in A - B', 'Songs in A - B'],
    ['(What\'s the Story) Morning Glory?', 'Morning Glory?'],
    ['()', '()'],
  ])('reads %j as %j', (title, plain) => expect(plainTitle(title)).toBe(plain));
});

describe('refreshing', () => {
  const NEW = album('11111111-0000-4000-8000-000000000009', 'Tomorrow\'s Harvest', { date: '2013-06-05' });

  it('monitors and reports new albums of a monitored artist, by itself', async () => {
    const { world, db, metadata, albums, age } = await setup(undefined, { firstRefreshMs: 5, refreshEveryMs: 20 });
    await metadata.ensureArtist(BOC.mbid, 'none');
    metadata.monitor(1, 'future');
    world[0]!.albums.push(NEW);
    age(2);
    // Yesterday's answers are too old for this.
    db.update(musicbrainzCache).set({ fetchedAt: new Date(Date.now() - DAY) }).run();
    const reported = new Promise<number[]>((resolve) => (metadata.onNewAlbums = resolve));
    metadata.start();
    const ids = await reported;
    expect(albums().filter((a) => a.monitored).map((a) => [a.id, a.title])).toEqual([[ids[0], NEW.title]]);
  });

  it.each([
    ['the artist is not monitored', { monitored: false, monitorNew: true }],
    ['only chosen albums are wanted', { monitored: true, monitorNew: false }],
  ])('adds new albums without monitoring them when %s', async (_why, flags) => {
    const { world, db, metadata, albums, artist } = await setup();
    addToLibrary(db, BOC, flags);
    world[0]!.albums.push(NEW);
    metadata.onNewAlbums = vi.fn();
    await metadata.refreshArtist(artist());
    expect(albums().find((a) => a.mbid === NEW.mbid)).toMatchObject({ monitored: false });
    expect(metadata.onNewAlbums).not.toHaveBeenCalled();
  });

  it('updates changed albums, and drops ones gone from MusicBrainz only when nothing depends on them', async () => {
    const { world, db, metadata, albums, artist } = await setup();
    addToLibrary(db, BOC, { files: [CHILDREN.mbid] });
    db.update(musicAlbums).set({ addedAt: new Date(Date.now() - 3 * DAY) }).run();
    const ep = world[0]!.albums[2]!;
    ep.title = 'Renamed';
    world[0]!.albums = [ep];
    await metadata.refreshArtist(artist());
    // Geogaddi had no files and was not monitored.
    expect(albums().map((a) => a.title)).toEqual(['Music Has the Right to Children', 'Renamed']);
  });

  it('refreshes monitored artists daily and others weekly', async () => {
    const { db, metadata, artist, age } = await setup(undefined, { firstRefreshMs: 60_000 });
    addToLibrary(db, BOC);
    addToLibrary(db, WORLD[1], { monitored: false });
    metadata.start();
    age(2);
    const before = artist().refreshedAt!.getTime();
    await metadata.refreshDue();
    expect(artist().refreshedAt!.getTime()).toBeGreaterThan(before);
    expect(Date.now() - artist(WORLD[1]!.mbid).refreshedAt!.getTime()).toBeGreaterThan(DAY);
    age(8);
    await metadata.refreshDue();
    expect(Date.now() - artist(WORLD[1]!.mbid).refreshedAt!.getTime()).toBeLessThan(DAY);
  });

  it('gives up on the round when MusicBrainz is down, and stops when told to', async () => {
    const { db, fake, metadata, age } = await setup(undefined, { firstRefreshMs: 60_000 });
    addToLibrary(db, BOC);
    addToLibrary(db, WORLD[1]);
    metadata.start();
    age(8);
    fake.down.musicbrainz = true;
    await metadata.refreshDue();
    expect(new Set(fake.hits).size).toBe(1); // the first artist, asked for again, and no others
    const before = fake.hits.length;
    metadata.stop();
    await metadata.refreshDue();
    expect(fake.hits).toHaveLength(before);
  });
});

it('keeps track rows out of other albums', async () => {
  const { db, metadata } = await setup();
  await metadata.ensureAlbum(GEOGADDI.mbid);
  await metadata.ensureAlbum(CHILDREN.mbid);
  expect(db.select().from(musicTracks).all()).toHaveLength(6);
});
