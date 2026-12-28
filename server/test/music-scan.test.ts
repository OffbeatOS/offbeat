import { eq } from 'drizzle-orm';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { sameMillisecond } from '../src/music/moves.js';
import { describe, expect, it } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, plays, rootFolders, users } from '../src/db/schema.js';
import { MusicFileError, MusicFiles } from '../src/library/music-files.js';
import { FolderProblem, isSystemFolder } from '../src/music/root-folders.js';
import { type TestTags, flac, mp3, put } from './audio-files.js';
import { DRUBLIC, WALL } from './fake-metadata.js';
import { library, tempFolder, tree } from './music-helpers.js';

const TITLES = ['Linoleum', 'Leave It Alone', 'Dig'];
const tagsFor = (i: number, more: TestTags = {}): TestTags => ({ title: TITLES[i], artist: 'NOFX', album: 'Punk in Drublic', track: i + 1, ...more });

/** Punk in Drublic in a folder, tagged. */
function putDrublic(music: string, folder = 'NOFX/Punk in Drublic', more: TestTags = {}) {
  return TITLES.map((_, i) => put(path.join(music, folder, `${i + 1}.flac`), flac(tagsFor(i, more))));
}
const ALL_LINKED = { Linoleum: 'NOFX/Punk in Drublic/1.flac', 'Leave It Alone': 'NOFX/Punk in Drublic/2.flac', Dig: 'NOFX/Punk in Drublic/3.flac' };

describe('scanning', () => {
  it('finds files, matches them to albums, and adds the artist with nothing monitored', async () => {
    const { music, store, db, files, linked } = await library();
    putDrublic(music);
    put(path.join(music, 'NOFX/Punk in Drublic/cover.jpg'), 'image');
    put(path.join(music, 'NOFX/Punk in Drublic/._1.flac'), 'mac leftovers');
    expect(store.scanStatus()).toMatchObject({ state: 'never', matched: 0 });
    const scan = store.scan();
    expect(store.scanStatus().state).toBe('running');
    await scan;
    expect(store.scanStatus()).toMatchObject({ state: 'done', scanned: 3, total: 3, matched: 3, unmatched: 0, error: null, finishedAt: expect.any(String) });
    expect(linked()).toEqual(ALL_LINKED);
    expect(files()[0]).toMatchObject({ quality: 'lossless', codec: 'FLAC', sampleRate: 44_100, bitDepth: 16, channels: 2 });
    expect(db.select().from(musicArtists).get()).toMatchObject({ name: 'NOFX', monitored: false });
    expect(db.select().from(musicAlbums).get()).toMatchObject({ monitored: false });
  });

  it('misses no file in a big folder', async () => {
    const { music, store, files } = await library();
    for (let i = 0; i < 700; i++) put(path.join(music, `Album ${i % 70}`, `${i}.flac`), flac({ title: `Song ${i}` }));
    await store.scan();
    expect(files()).toHaveLength(700);
    expect(store.scanStatus()).toMatchObject({ state: 'done', scanned: 700, total: 700, unmatched: 700 });
  });

  it('never writes to the disk', async () => {
    const { music, store } = await library();
    putDrublic(music);
    const look = () => tree(music).map((name) => [name, statSync(path.join(music, name)).mtimeMs, readFileSync(path.join(music, name)).toString('base64')]);
    const before = look();
    await store.scan();
    await store.scan();
    expect(look()).toEqual(before);
  });

  it('uses the MusicBrainz ids in tags without searching, and the edition they name', async () => {
    const { music, store, metadata, linked, db } = await library();
    const deluxe = DRUBLIC.releases[1]!;
    deluxe.tracks.forEach((track, i) =>
      // Titles and numbers are useless; only the ids say what this is.
      put(path.join(music, 'x', `${i}.flac`), flac({ title: `t${i}`, releaseGroup: DRUBLIC.mbid, release: deluxe.mbid, recording: track.recording })),
    );
    await store.scan();
    expect(metadata.calls.some((call) => call.startsWith('identify'))).toBe(false);
    expect(db.select().from(musicAlbums).get()!.releaseMbid).toBe(deluxe.mbid);
    expect(Object.values(linked())).toEqual([0, 1, 2, 3, 4].map((i) => `x/${i}.flac`));
  });

  it('picks the edition that fits when the editions are known', async () => {
    const editions = async () =>
      DRUBLIC.releases.map((r) => ({ releaseMbid: r.mbid, tracks: r.tracks.map((t, i) => ({ title: t.title, medium: 1, position: i + 1, durationMs: 3000, recordingMbid: null })) }));
    const { music, store, db, linked } = await library({ editions });
    DRUBLIC.releases[1]!.tracks.forEach((t, i) => put(path.join(music, 'NOFX/Punk in Drublic', `${i + 1}.flac`), flac({ title: t.title, artist: 'NOFX', album: 'Punk in Drublic', track: i + 1 })));
    await store.scan();
    expect(db.select().from(musicAlbums).get()!.releaseMbid).toBe(DRUBLIC.releases[1]!.mbid);
    expect(Object.values(linked()).filter(Boolean)).toHaveLength(5);
  });

  it('joins disc folders, and reads names when there are no tags', async () => {
    const { music, store, linked } = await library();
    const base = path.join(music, 'Pink Floyd', 'The Wall (1979)');
    put(path.join(base, 'CD1', '01 - In the Flesh.flac'), flac());
    put(path.join(base, 'CD1', '02 - The Thin Ice.flac'), flac());
    put(path.join(base, 'CD2', '01 - Hey You.flac'), flac());
    put(path.join(base, 'CD2', '02 - Is There Anybody Out There.flac'), flac());
    await store.scan();
    expect(Object.values(linked())).toEqual(tree(music));
  });

  it('leaves unsure files unmatched, keeps their tags, and does not keep an artist added for a wrong guess', async () => {
    const { music, store, metadata, files, db } = await library();
    put(path.join(music, 'demo', '1.mp3'), mp3({ title: 'Garage Take', artist: 'My Band', album: 'Demos' }));
    metadata.guesses.set('My Band/Demos', [{ releaseGroupMbid: WALL.mbid, score: 95 }, { releaseGroupMbid: DRUBLIC.mbid, score: 40 }]);
    await store.scan();
    expect(store.scanStatus()).toMatchObject({ state: 'done', matched: 0, unmatched: 1 });
    expect(JSON.parse(files()[0]!.tags)).toMatchObject({ title: 'Garage Take', artist: 'My Band', album: 'Demos' });
    expect(files()[0]).toMatchObject({ albumId: null, quality: 'mp3-320' });
    expect(db.select().from(musicArtists).all()).toEqual([]);
    expect(metadata.calls).not.toContain(`album ${DRUBLIC.mbid}`);
  });

  it('lists broken files without failing', async () => {
    const { music, store, files } = await library();
    putDrublic(music);
    put(path.join(music, 'NOFX/Punk in Drublic/4.flac'), 'this is not audio');
    put(path.join(music, 'NOFX/Punk in Drublic/5.mp3'), '');
    await store.scan();
    expect(store.scanStatus()).toMatchObject({ state: 'done', matched: 3, unmatched: 2 });
    expect(files().filter((f) => f.albumId === null).map((f) => f.quality)).toEqual(['unknown', 'unknown']);
  });

  it('reads only what changed, and matches retagged files again', async () => {
    const { music, store, metadata, files, linked } = await library();
    const paths = putDrublic(music);
    await store.scan();
    const before = files();
    metadata.calls = [];
    await store.scan();
    expect(files()).toEqual(before);
    expect(metadata.calls).toEqual([]);

    put(paths[2]!, flac({ ...tagsFor(2), title: 'Dug', album: 'Other Album' }));
    utimesSync(paths[2]!, new Date(), new Date(Date.now() + 5000));
    await store.scan();
    expect(files().map((f) => f.id)).toEqual(before.map((f) => f.id));
    expect(linked()).toMatchObject({ Linoleum: 'NOFX/Punk in Drublic/1.flac', Dig: null });
    expect(files()[2]!.albumId).toBeNull();
  });

  it('keeps a file\u2019s id when it is moved, and forgets one that is deleted', async () => {
    const { music, store, files, db } = await library();
    const paths = putDrublic(music);
    await store.scan();
    const user = db.insert(users).values({ username: 'sam', passwordHash: 'x' }).returning().get();
    const [first, second] = files();
    db.insert(plays)
      .values([first!, second!].map((f) => ({ userId: user.id, trackFileId: f.id, title: 'x', artistName: 'x', albumTitle: 'x', mimeType: 'audio/flac', playedAt: new Date() })))
      .run();
    mkdirSync(path.join(music, 'Sorted'));
    renameSync(paths[0]!, path.join(music, 'Sorted', 'Linoleum.flac'));
    // Two files with one size and time could be swapped, so make this one its own.
    utimesSync(path.join(music, 'Sorted', 'Linoleum.flac'), new Date(), sameMillisecond(first!.modifiedAt));
    rmSync(paths[1]!);
    await store.scan();
    expect(files().find((f) => f.id === first!.id)?.path).toBe(path.join(music, 'Sorted', 'Linoleum.flac'));
    expect(files().some((f) => f.id === second!.id)).toBe(false);
    expect(db.select().from(plays).all().map((p) => p.trackFileId)).toEqual([first!.id, 0]);
  });

  it('forgets nothing when a root folder is missing or empty, or part of it cannot be read', async () => {
    const { base, music, store, files, linked } = await library();
    putDrublic(music);
    await store.scan();
    const before = files();

    renameSync(music, path.join(base, 'unplugged'));
    await store.scan();
    expect(store.scanStatus()).toMatchObject({ state: 'failed', error: expect.stringContaining('Check that the folder is mounted') });
    expect(files()).toEqual(before);

    mkdirSync(music); // The bare mount point.
    await store.scan();
    expect(store.scanStatus()).toMatchObject({ state: 'failed', error: expect.stringContaining('Nothing was forgotten') });
    expect(files()).toEqual(before);
    expect((await store.folders.view())[0]!.problem).toContain('Check that its disk is mounted');

    // Something else in the mount point is still not the library.
    put(path.join(music, 'readme.txt'), 'x');
    await store.scan();
    expect(files()).toEqual(before);

    rmSync(music, { recursive: true });
    renameSync(path.join(base, 'unplugged'), music);
    await store.scan();
    expect(store.scanStatus().state).toBe('done');
    expect(linked()).toEqual(ALL_LINKED);
  });

  it('does not follow links, or look in recycle and downloads folders', async () => {
    const { music, store, files, settings } = await library();
    const outside = tempFolder();
    put(path.join(outside, 'secret.flac'), flac(tagsFor(0)));
    symlinkSync(outside, path.join(music, 'link'), 'junction');
    put(path.join(music, '.offbeat-recycle', '2026-01-01', 'old.flac'), flac(tagsFor(0)));
    put(path.join(music, '@eaDir', 'thumb.mp3'), mp3());
    put(path.join(music, 'bin', 'old.flac'), flac(tagsFor(0)));
    settings.set('library', { recycleFolder: path.join(music, 'bin') }, { encrypted: false });
    put(path.join(music, '...And Justice', '1.flac'), flac({ title: 'Blackened' }));
    await store.scan();
    expect(files().map((f) => path.relative(music, f.path))).toEqual([path.join('...And Justice', '1.flac')]);
  });

  it('gives up on MusicBrainz when it is down, says so, and carries on later', async () => {
    const { music, store, metadata, linked } = await library();
    putDrublic(music);
    for (let i = 0; i < 6; i++) put(path.join(music, `Band ${i}`, 'Album', '1.flac'), flac({ title: 'x', artist: `Band ${i}`, album: 'Album' }));
    metadata.down = true;
    await store.scan();
    expect(store.scanStatus()).toMatchObject({ state: 'failed', matched: 0, unmatched: 9, error: expect.stringContaining('MusicBrainz could not be reached') });
    expect(metadata.calls).toHaveLength(3);
    metadata.down = false;
    await store.scan();
    expect(linked()).toEqual(ALL_LINKED);
  });

  it('links a better copy of a track, and keeps both files', async () => {
    const { music, store, linked, files } = await library();
    TITLES.forEach((_, i) => put(path.join(music, 'a', `${i}.mp3`), mp3(tagsFor(i))));
    TITLES.forEach((_, i) => put(path.join(music, 'b', `${i}.flac`), flac(tagsFor(i))));
    await store.scan();
    expect(Object.values(linked())).toEqual(['b/0.flac', 'b/1.flac', 'b/2.flac']);
    expect(files()).toHaveLength(6);
    expect(store.scanStatus()).toMatchObject({ matched: 6 });
  });

  it('runs one scan at a time, and again when a folder was added meanwhile', async () => {
    const { base, music, store, files } = await library();
    putDrublic(music);
    const first = store.scan();
    expect(store.scan()).toBe(first);
    const other = path.join(base, 'more');
    put(path.join(other, 'NOFX/Punk in Drublic/9.flac'), flac(tagsFor(0)));
    await store.folders.add(other);
    await store.scan();
    expect(files()).toHaveLength(4);
  });

  it('carries on after a restart in the middle, and scans by itself only when due', async () => {
    const { music, store, settings, db, linked } = await library({ scanEveryMs: 60_000 });
    putDrublic(music);
    settings.set('library-scan', { state: 'running', scanned: 1, total: 3, finishedAt: null, error: null }, { encrypted: false });
    expect(store.scanStatus()).toMatchObject({ state: 'failed', error: expect.stringContaining('interrupted') });
    store.start();
    expect(store.scanStatus().state).toBe('running');
    await store.scan();
    expect(linked()).toEqual(ALL_LINKED);
    store.stop();

    db.delete(musicFiles).run();
    store.start();
    expect(store.scanStatus().state).toBe('done');
    store.stop();
  });

  it('stops quietly in the middle, and stays unfinished until the next start', async () => {
    const { music, store, settings } = await library();
    putDrublic(music);
    const scan = store.scan();
    store.stop();
    await scan;
    expect(settings.get('library-scan', (await import('zod')).z.any())).toMatchObject({ state: 'running' });
  });

  it('links earlier plays by recording, or by exact artist, album, and title', async () => {
    const { music, store, db, files } = await library();
    putDrublic(music);
    const user = db.insert(users).values({ username: 'sam', passwordHash: 'x' }).returning().get();
    const play = (title: string, more: object = {}) => ({ userId: user.id, trackFileId: 0, title, artistName: 'NOFX', albumTitle: 'Punk in Drublic', mimeType: 'audio/mpeg', playedAt: new Date(), ...more });
    db.insert(plays)
      .values([
        play('Old name', { recordingMbid: DRUBLIC.releases[0]!.tracks[0]!.recording }),
        play('Leave It Alone'),
        play('Dig', { artistName: 'nofx' }),
        play('Dig', { trackFileId: 77 }),
      ])
      .run();
    await store.scan();
    const [one, two] = files();
    expect(db.select().from(plays).all().map((p) => [p.trackFileId, p.mimeType])).toEqual([
      [one!.id, 'audio/flac'],
      [two!.id, 'audio/flac'],
      [0, 'audio/mpeg'],
      [77, 'audio/mpeg'],
    ]);
  });
});

describe('root folders', () => {
  it('refuses folders that are missing, files, relative, nested, repeated, or the system\u2019s', async () => {
    const { base, music, downloads, store, settings } = await library();
    const refused = (folder: string) => expect(store.folders.add(folder)).rejects;
    await refused(path.join(base, 'nope')).toThrow('Not found');
    await refused(put(path.join(base, 'file'), 'x')).toThrow('is a file');
    await refused('music').toThrow('full path');
    await refused(music).toThrow('already a music folder');
    await refused(music + path.sep).toThrow('already a music folder');
    mkdirSync(path.join(music, 'inner'));
    await refused(path.join(music, 'inner')).toThrow('cannot be inside another');
    await refused(base).toThrow('cannot be inside another');
    symlinkSync(music, path.join(base, 'alias'), 'junction');
    await refused(path.join(base, 'alias')).toThrow('already a music folder');
    settings.set('download-path', { remote: '/x', local: downloads }, { encrypted: false });
    await refused(downloads).toThrow('separate folders');
    await refused(path.parse(process.env.SystemRoot ?? '/etc').root).toThrow('belongs to the system');
    await expect(store.folders.add(base)).rejects.toThrow(FolderProblem);
    expect(store.folders.list()).toHaveLength(1);
  });

  it('knows Offbeat\u2019s own folder and the system\u2019s', () => {
    const own = path.resolve('/srv/offbeat/config');
    expect(isSystemFolder(path.join(own, 'x'), [own])).toBe(true);
    expect(isSystemFolder(path.dirname(own), [own])).toBe(true);
    if (process.platform === 'win32') return;
    for (const folder of ['/', '/etc', '/usr/share/music', '/mnt', '/app']) expect(isSystemFolder(folder), folder).toBe(true);
    for (const folder of ['/music', '/mnt/music', '/home/sam/Music', '/tmp/x']) expect(isSystemFolder(folder), folder).toBe(false);
  });

  it('forgets a folder, its files, and artists nobody asked for, but touches nothing on disk', async () => {
    const { music, store, db, files } = await library();
    putDrublic(music);
    const base = path.join(music, 'Pink Floyd', 'The Wall');
    WALL.releases[0]!.tracks.forEach((t, i) => put(path.join(base, `${i}.flac`), flac({ title: t.title, artist: 'Pink Floyd', album: 'The Wall', disc: t.disc, track: (i % 2) + 1 })));
    await store.scan();
    db.update(musicArtists).set({ monitored: true }).where(eq(musicArtists.name, 'Pink Floyd')).run();
    const before = tree(music);
    expect(store.folders.remove(store.folders.list()[0]!.id)).toBe(true);
    expect(store.folders.remove(999)).toBe(false);
    expect(files()).toEqual([]);
    expect(db.select().from(musicArtists).all().map((a) => a.name)).toEqual(['Pink Floyd']);
    expect(db.select().from(rootFolders).all()).toEqual([]);
    expect(tree(music)).toEqual(before);
  });
});

describe('MusicFiles', () => {
  it('gives a real path for a file id, and nothing outside the root folders', async () => {
    const { base, music, store, files, db } = await library();
    const paths = putDrublic(music);
    await store.scan();
    const service = new MusicFiles(db);
    const id = files()[0]!.id;
    expect(await service.file(id)).toMatchObject({ trackFileId: id, path: paths[0], mimeType: 'audio/flac' });
    await expect(service.file(999)).rejects.toThrow(MusicFileError);

    const secret = put(path.join(base, 'secret', '1.flac'), 'x');
    const point = (to: string) => db.update(musicFiles).set({ path: to }).where(eq(musicFiles.id, id)).run();
    point(secret);
    await expect(service.file(id)).rejects.toThrow('outside the music folders');
    point(`${music}${path.sep}..${path.sep}secret${path.sep}1.flac`);
    await expect(service.file(id)).rejects.toThrow('outside the music folders');
    symlinkSync(path.join(base, 'secret'), path.join(music, 'link'), 'junction');
    point(path.join(music, 'link', '1.flac'));
    await expect(service.file(id)).rejects.toThrow('outside the music folders');
    point(path.join(music, 'gone.flac'));
    await expect(service.file(id)).rejects.toThrow('Not found');
  });
});

