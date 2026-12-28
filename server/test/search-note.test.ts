import type { FoundRelease, ReleaseQuality } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { musicAlbums } from '../src/db/schema.js';
import type { PickRules } from '../src/music/pick.js';
import { searchNote } from '../src/music/search-note.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';

const release = (over: Partial<FoundRelease> = {}): FoundRelease => ({
  id: 'a',
  title: 'Artist - Album',
  indexer: 'Alpha',
  protocol: 'usenet',
  sizeBytes: 1,
  ageDays: 10,
  seeders: null,
  quality: 'lossless',
  confidence: 95,
  accepted: true,
  reasons: [],
  ...over,
});
const note = (releases: FoundRelease[], { current = null, refusals = [], ...rules }: Partial<PickRules> & { current?: ReleaseQuality | null; refusals?: string[] } = {}) =>
  searchNote({
    releases,
    current,
    refusals,
    rules: { qualities: ['lossless', 'mp3-320'], upgradeUntil: 'lossless', missing: current === null, blocked: new Set(), ...rules },
  });

describe('why a search downloaded nothing', () => {
  it('speaks about the releases that came closest', () => {
    const other = release({ accepted: false, confidence: 0, reasons: ['A different album'] });
    const unsure = release({ confidence: 70 });
    const torrent = release({ protocol: 'torrent' });
    const lossy = release({ quality: 'lossy' });
    expect(note([])).toBe('Nothing found.');
    expect(note([other, other])).toBe('2 releases found, but none of them is this album.');
    expect(note([other, unsure])).toBe('1 release found, none sure enough to download without asking you.');
    expect(note([other, unsure, torrent])).toBe('Found only as torrents, which Offbeat does not download.');
    expect(note([other, torrent, lossy, release({ quality: 'mp3-v0' })])).toBe('Found only in Lossy and MP3 V0, which you do not accept.');
    expect(note([lossy, release({ quality: 'mp3-320' })], { current: 'mp3-320' })).toBe('Nothing better than the MP3 320 you have.');
    expect(note([lossy, release()], { blocked: new Set(['a']) })).toBe('The only release that fits was tried before.');
  });

  it('says what was wrong with the closest one when none fits', () => {
    const disc = release({ accepted: false, confidence: 50, reasons: ['Only one disc of the album'] });
    const other = release({ accepted: false, confidence: 0, reasons: ['A different artist'] });
    expect(note([other, disc])).toBe('2 releases found, but none fits. About the closest one: only one disc of the album.');
  });

  it('passes on what an indexer said when it refused', () => {
    expect(note([release()], { refusals: ['The indexer refused this download: Daily limit reached'] })).toBe(
      'A release was found, but could not be downloaded. The indexer refused this download: Daily limit reached.',
    );
  });
});

describe('a search that downloads nothing', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((run) => run()));
  });
  const setup = async (options: Parameters<typeof acquisitionApp>[1] = {}) => {
    const made = await acquisitionApp(cleanup, options);
    const noteOf = (id: number) => made.db.select().from(musicAlbums).where(eq(musicAlbums.id, id)).get()!.searchNote;
    const search = async (id: number) => {
      made.app.acquisition.search([id]);
      await made.app.acquisition.idle();
      return noteOf(id);
    };
    return { ...made, noteOf, search };
  };

  it('leaves its reason on the album, until a search downloads something', async () => {
    const { db, call, prowlarr, search } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) MP3 128kbps')];
    expect(await search(id)).toBe('Found only in Lossy, which you do not accept.');
    expect((await call('GET', `/albums/${GEOGADDI}`)).json()).toMatchObject({ searchNote: 'Found only in Lossy, which you do not accept.', searchedAt: expect.any(String) });
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) FLAC')];
    expect(await search(id)).toBeNull();
  });

  it('says so for every album somebody asked for when the indexers are down, without their address', async () => {
    const { app, db, prowlarr, noteOf } = await setup();
    const ids = BOC.albums.map((a) => seedAlbum(db, a.mbid).id);
    prowlarr.state.results = () => 500;
    app.acquisition.search(ids);
    await app.acquisition.idle();
    for (const id of ids) {
      expect(noteOf(id)).toContain('the indexers did not answer properly');
      expect(noteOf(id)).not.toContain('127.0.0.1');
    }
  });

  it('is refused with the reason when it would do nothing', async () => {
    const { app, db, call, start } = await setup();
    seedAlbum(db, BOC.albums[0]!.mbid, { tracks: 2, files: 2 });
    seedAlbum(db, BOC.albums[2]!.mbid, { releaseDate: '2099-01-01' });
    seedAlbum(db, GEOGADDI);
    await start();
    const refusal = async (mbid: string) => {
      const res = await call('POST', `/albums/${mbid}/search`);
      return [res.statusCode, res.json<{ message: string }>().message];
    };
    expect(await refusal(BOC.albums[0]!.mbid)).toEqual([409, 'You already have this album in the quality you want.']);
    expect(await refusal(BOC.albums[2]!.mbid)).toEqual([409, 'This album comes out on 2099-01-01. Offbeat looks for it from then on.']);
    expect(await refusal(GEOGADDI)).toEqual([409, 'This album is already downloading.']);
    expect(app.acquisition.searching()).toEqual([]);
  });

  it('is refused, and noted on what was just added, while nothing is connected', async () => {
    const { db, call, search } = await setup({ connect: false });
    const { id } = seedAlbum(db, GEOGADDI);
    const res = await call('POST', `/albums/${GEOGADDI}/search`);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ message: string }>().message).toContain('Connect an indexer');
    expect(await search(id)).toContain('Not searched.');
  });
});
