import type { ArtistDetail, QualityProfile, WantedResponse } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums, musicArtists, musicFiles, qualityProfiles } from '../src/db/schema.js';
import { linkFiles } from '../src/music/albums.js';
import { optionsForArtist } from '../src/music/profiles.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { WORLD } from './fake-catalog.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

async function setup() {
  const made = await acquisitionApp(cleanup);
  const patch = (url: string, payload: object) => made.app.inject({ method: 'PATCH', url: `/api/v1${url}`, headers: { cookie: made.cookie }, payload });
  const create = async (over: object = {}) => (await made.call('POST', '/profiles', { name: 'Small files', qualities: ['mp3-v0', 'mp3-320'], upgradeUntil: 'mp3-320', ...over })).json<QualityProfile>();
  return { ...made, patch, create };
}

describe('quality profiles', () => {
  it('are created, changed, and listed with how many artists use them', async () => {
    const { db, call, create, patch } = await setup();
    seedAlbum(db, GEOGADDI);
    const profile = await create();
    expect(profile).toEqual({ id: profile.id, name: 'Small files', qualities: ['mp3-v0', 'mp3-320'], upgradeUntil: 'mp3-320', artists: 0 });
    expect((await patch(`/artists/${BOC.mbid}`, { profileId: profile.id })).json<ArtistDetail>()).toMatchObject({ profileId: profile.id, monitored: true });
    const changed = await call('PUT', `/profiles/${profile.id}`, { name: 'Tiny', qualities: ['lossy', 'lossy'], upgradeUntil: null });
    expect(changed.json()).toEqual({ id: profile.id, name: 'Tiny', qualities: ['lossy'], upgradeUntil: null, artists: 1 });
    expect((await call('GET', '/profiles')).json()).toEqual([changed.json()]);
  });

  it('refuses a name that is taken, no qualities, and a limit that is not accepted', async () => {
    const { call, create } = await setup();
    const { id } = await create();
    const body = { name: 'Other', qualities: ['lossless'], upgradeUntil: null };
    expect((await call('POST', '/profiles', { ...body, name: 'small FILES' })).statusCode).toBe(409);
    expect((await call('PUT', `/profiles/${id}`, { ...body, name: 'small FILES' })).statusCode).toBe(200);
    expect((await call('POST', '/profiles', { ...body, qualities: [] })).statusCode).toBe(400);
    expect((await call('POST', '/profiles', { ...body, upgradeUntil: 'lossy' })).statusCode).toBe(400);
    expect((await call('PUT', '/profiles/99', body)).statusCode).toBe(404);
  });

  it('leave their artists with the qualities in Settings when deleted', async () => {
    const { db, call, create, patch } = await setup();
    seedAlbum(db, GEOGADDI);
    const { id } = await create();
    await patch(`/artists/${BOC.mbid}`, { profileId: id });
    expect((await call('DELETE', `/profiles/${id}`)).statusCode).toBe(204);
    expect(db.select().from(musicArtists).get()!.profileId).toBeNull();
    expect((await call('DELETE', `/profiles/${id}`)).statusCode).toBe(404);
    expect((await patch(`/artists/${BOC.mbid}`, { profileId: id })).statusCode).toBe(404);
  });

  it('decide which release is downloaded, and why none is', async () => {
    const { app, db, create, patch, prowlarr, sab } = await setup();
    const album = seedAlbum(db, GEOGADDI);
    const { id } = await create();
    await patch(`/artists/${BOC.mbid}`, { profileId: id });
    const search = async () => {
      app.acquisition.search([album.id]);
      await app.acquisition.idle();
    };
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) FLAC')];
    await search();
    expect(sab.state.jobs).toEqual([]);
    expect(db.select().from(musicAlbums).get()!.searchNote).toBe('Found only in Lossless, which you do not accept.');
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) FLAC'), offer('Boards of Canada - Geogaddi (2002) MP3 V0')];
    await search();
    expect(db.select().from(downloads).get()).toMatchObject({ quality: 'mp3-v0' });
  });

  it('decide what still wants a better quality, for each artist on their own', async () => {
    const { app, db, call, create, patch } = await setup();
    const other = WORLD[1]!.albums[0]!.mbid;
    // The same files: good enough for one artist, not for the other.
    const long = { tracks: 2, files: 2, quality: 'mp3-v0' as const, filesAddedAt: new Date(Date.now() - 90 * 86_400_000) };
    seedAlbum(db, GEOGADDI, long);
    const theirs = seedAlbum(db, other, long);
    const { id } = await create({ upgradeUntil: 'mp3-v0' });
    await patch(`/artists/${BOC.mbid}`, { profileId: id });
    expect((await call('GET', '/wanted?kind=upgrade')).json<WantedResponse>().albums).toMatchObject([{ mbid: other, upgradeUntil: 'lossless' }]);
    expect(app.acquisition.due().map((a) => a.id)).toEqual([theirs.id]);
  });

  it('decide which new posts are downloaded, and for which albums they are welcome', async () => {
    const { app, db, create, patch, prowlarr } = await setup();
    // Settings want lossless; the profile is content with these files.
    const album = seedAlbum(db, GEOGADDI, { tracks: 2, files: 2, quality: 'mp3-v0' });
    const all = () => app.acquisition.due(Date.now(), true).map((a) => a.id);
    const { id } = await create({ upgradeUntil: 'mp3-v0' });
    expect(all()).toEqual([album.id]);
    await patch(`/artists/${BOC.mbid}`, { profileId: id });
    expect(all()).toEqual([]);
    const { releases } = await app.finder.releases(GEOGADDI);
    expect(releases[0]!.quality).toBe('lossless');
    expect(await app.acquisition.consider(album.id, releases)).toBe(false);

    // Missing, and the profile takes small files only.
    db.delete(musicFiles).run();
    expect(await app.acquisition.consider(album.id, releases)).toBe(false);
    prowlarr.state.results = () => [offer('Boards of Canada - Geogaddi (2002) FLAC'), offer('Boards of Canada - Geogaddi (2002) MP3 V0')];
    await app.newPosts.check();
    expect(db.select().from(downloads).all()).toMatchObject([{ quality: 'mp3-v0' }]);
  });

  it('decide which of two files of a track is kept', async () => {
    const { app, db, create, patch } = await setup();
    const album = seedAlbum(db, GEOGADDI, { tracks: 1, files: 1, quality: 'lossless' });
    const { id } = await create();
    const file = db
      .insert(musicFiles)
      .values({ path: '/music/new', size: 1, modifiedAt: 1, quality: 'mp3-v0', tags: JSON.stringify({ title: 'Track 1', track: 1 }) })
      .returning()
      .get();
    expect(linkFiles(db, app.settings, album.id, [file.id])).toBe(0);
    await patch(`/artists/${BOC.mbid}`, { profileId: id });
    expect(linkFiles(db, app.settings, album.id, [file.id])).toBe(1);
  });

  it('fall back to Settings when what is stored makes no sense', async () => {
    const { app, db } = await setup();
    const album = seedAlbum(db, GEOGADDI);
    const { id } = db.insert(qualityProfiles).values({ name: 'Old', qualities: '["wax cylinder"]', upgradeUntil: null }).returning().get();
    db.update(musicArtists).set({ profileId: id }).run();
    expect(optionsForArtist(db, app.settings, album.artistId).qualities).toContain('lossless');
  });
});

describe('PATCH /artists', () => {
  it('changes monitoring and profile of several artists, and leaves out ones that are not there', async () => {
    const { db, create, patch, app } = await setup();
    const albums = BOC.albums.map((a) => seedAlbum(db, a.mbid, { monitored: false, artistMonitored: false, type: 'Album' }));
    seedAlbum(db, WORLD[1]!.albums[0]!.mbid, { monitored: false, artistMonitored: false, type: 'Album' });
    const { id } = await create();
    const mbids = [BOC.mbid, WORLD[1]!.mbid, '99999999-0000-4000-8000-000000000000'];
    const res = await patch('/artists', { mbids, monitor: 'latest', profileId: id });
    expect(res.json()).toEqual({ updated: 2 });
    expect(db.select().from(musicArtists).all()).toMatchObject([{ monitored: true, profileId: id }, { monitored: true, profileId: id }]);
    expect(db.select().from(musicAlbums).where(eq(musicAlbums.monitored, true)).all().map((a) => a.mbid)).toEqual([GEOGADDI, WORLD[1]!.albums[0]!.mbid]);
    // Nothing is searched in one go.
    expect(app.acquisition.searching()).toEqual([]);

    await patch('/artists', { mbids, monitor: 'none' });
    expect(db.select().from(musicArtists).all()).toMatchObject([{ monitored: false, profileId: id }, { monitored: false, profileId: id }]);
    expect(albums).toHaveLength(3);
  });

  it('changes nothing when the profile does not exist', async () => {
    const { db, patch } = await setup();
    seedAlbum(db, GEOGADDI);
    expect((await patch('/artists', { mbids: [BOC.mbid], monitor: 'none', profileId: 7 })).statusCode).toBe(404);
    expect(db.select().from(musicArtists).get()!.monitored).toBe(true);
  });
});
