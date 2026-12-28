import { eq } from 'drizzle-orm';
import { chmodSync, linkSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays } from '../src/db/schema.js';
import type { Progress } from '../src/music/file-job.js';
import type { FileStore } from '../src/music/files.js';
import type { Target } from '../src/music/removing.js';
import { parseStoredTags } from '../src/music/tags.js';
import { flac, mp3, put } from './audio-files.js';
import { breaksAnywhere } from './break-anywhere.js';
import { disk, fail } from './broken-disk.js';
import { DRUBLIC } from './fake-metadata.js';
import { type Library, TITLES, snapshot, tagsFor, withAlbum } from './manage-helpers.js';
import { tree } from './music-helpers.js';
import { commentList, flacParts } from './tag-files.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xd, 0xa, 0x1a, 0xa, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 40, 0, 0, 0, 30]), Buffer.alloc(200, 3)]);
const album = (lib: Library): Target => ({ artist: lib.db.select().from(musicArtists).get()!, album: lib.db.select().from(musicAlbums).get()! });
const quiet = (over: Partial<Progress> = {}): Progress => ({ total: () => undefined, done: () => undefined, leave: () => undefined, stopping: () => false, ...over });
const NONE = { cover: false, clear: false };
const write = async (store: FileStore, lib: Library, choices = NONE, progress = quiet()) => {
  const { token } = await store.tagger.preview(album(lib), choices);
  await store.tagger.write(album(lib), token, choices, progress);
};
const at = (lib: Library, name: string) => path.join(lib.music, 'NOFX', 'Drublic', name);
const sound = (file: string) => flacParts(readFileSync(file)).sound.toString('base64');
const read = (file: string) => commentList(flacParts(readFileSync(file)).blocks.find((b) => b.type === 4)!.body);
const unlocked: string[] = [];
afterEach(() => {
  for (const file of unlocked.splice(0)) chmodSync(file, 0o666);
});

describe('writing tags to files in the library', () => {
  it('shows what will change, touching nothing, then writes it and keeps ids, plays, and the old files', async () => {
    const fetchCover = vi.fn(async () => null);
    const lib = await withAlbum(undefined, { fetchCover });
    const before = snapshot(lib);
    const plan = await lib.store.tagger.preview(album(lib), { cover: true, clear: false });
    expect(plan).toMatchObject({ unchanged: 0, recycleFolders: [path.join(lib.music, '.offbeat-recycle')], cover: true, clear: false });
    expect(plan.bytes).toBe(before.files.reduce((sum, file) => sum + file.size, 0));
    expect(plan.files[1]).toMatchObject({ path: 'NOFX/Drublic/2.flac', problem: null });
    expect(plan.files[1]!.changes).toEqual(
      expect.arrayContaining([
        { name: 'Album artist', from: null, to: 'NOFX' },
        { name: 'Date', from: null, to: '1994-07-19' },
        { name: 'Tracks on the disc', from: null, to: '3' },
        { name: 'Cover', from: null, to: 'cover.jpg' },
      ]),
    );
    expect(plan.files[1]!.changes.map((change) => change.name)).not.toContain('Title');
    expect(snapshot(lib)).toEqual(before);

    const steps: number[] = [];
    await lib.store.tagger.write(album(lib), plan.token, { cover: true, clear: false }, quiet({ done: (n) => steps.push(n), total: (n) => steps.push(n) }));
    expect(steps).toEqual([3, 1, 1, 1]);
    for (const [i] of TITLES.entries()) {
      const old = before.disk.find(([name]) => name === `music/NOFX/Drublic/${i + 1}.flac`)![1]!;
      const [recycled] = tree(lib.music).filter((name) => name.startsWith('.offbeat-recycle') && name.endsWith(`NOFX/Drublic/${i + 1}.flac`));
      expect(readFileSync(path.join(lib.music, recycled!)).toString('base64')).toBe(old);
      expect(sound(at(lib, `${i + 1}.flac`))).toBe(flacParts(Buffer.from(old, 'base64')).sound.toString('base64'));
      expect(read(at(lib, `${i + 1}.flac`))).toEqual(expect.arrayContaining([`TITLE=${TITLES[i]}`, 'ALBUMARTIST=NOFX', `MUSICBRAINZ_RELEASEGROUPID=${DRUBLIC.mbid}`]));
    }
    expect(tree(lib.music).filter((name) => !name.startsWith('.offbeat-recycle'))).toHaveLength(4);
    expect(new Map(lib.files().map((file) => [file.id, file.path]))).toEqual(new Map(before.files.map((file) => [file.id, file.path])));
    expect(lib.db.select().from(musicTracks).all()).toEqual(before.tracks);
    expect(lib.db.select().from(plays).all()).toEqual(before.plays);
    // The rows know what is in the files now, so a scan has nothing to do.
    expect(parseStoredTags(lib.files()[0]!.tags)).toMatchObject({ albumArtist: 'NOFX', releaseGroupMbid: DRUBLIC.mbid });
    const files = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(files);
    // The cover beside them is not an image, and there was none to fetch. That is not worth writing a file for.
    expect(fetchCover).toHaveBeenCalledOnce();
    expect(await lib.store.tagger.preview(album(lib), NONE)).toMatchObject({ files: [], unchanged: 3, bytes: 0 });
    const leave = vi.fn();
    await write(lib.store, lib, { cover: true, clear: false }, quiet({ leave }));
    expect(leave).toHaveBeenCalledTimes(3);
    expect(lib.files()).toEqual(files);
  });

  it('adds the cover beside the files, or else one from the internet, and asks for it once', async () => {
    const lib = await withAlbum();
    put(at(lib, 'cover.jpg'), PNG);
    await write(lib.store, lib, { cover: true, clear: false });
    for (const n of [1, 2, 3]) expect(readFileSync(at(lib, `${n}.flac`)).includes(PNG)).toBe(true);
    expect((await lib.store.tagger.preview(album(lib), { cover: true, clear: false })).files).toEqual([]);

    const fetchCover = vi.fn(async () => ({ body: PNG }));
    const online = await withAlbum(undefined, { fetchCover });
    await write(online.store, online, { cover: true, clear: false });
    expect(fetchCover.mock.calls).toEqual([[DRUBLIC.mbid]]);
    expect(readFileSync(at(online, '3.flac')).includes(PNG)).toBe(true);
  });

  it('removes other tags only when asked, and names them first', async () => {
    const lib = await withAlbum();
    const make = () => Buffer.from(flac(tagsFor(0, { albumArtist: 'x' }), { fill: 50 }).toString('latin1').replace('ALBUMARTIST=x', 'MY_COMMENTS=x'), 'latin1');
    put(at(lib, '1.flac'), make());
    await lib.store.scan();
    expect((await lib.store.tagger.preview(album(lib), { cover: false, clear: true })).files[0]!.changes).toContainEqual({ name: 'MY_COMMENTS', from: 'x', to: null });
    await write(lib.store, lib);
    expect(read(at(lib, '1.flac'))).toContain('MY_COMMENTS=x');
    await write(lib.store, lib, { cover: false, clear: true });
    expect(read(at(lib, '1.flac')).join()).not.toContain('MY_COMMENTS');
  });

  it('leaves files alone that it had better, says why, and writes the others', async () => {
    const lib = await withAlbum();
    put(at(lib, '1.flac'), Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), flac(tagsFor(0))]));
    await lib.store.scan();
    chmodSync(at(lib, '2.flac'), 0o444);
    unlocked.push(at(lib, '2.flac'));
    const plan = await lib.store.tagger.preview(album(lib), NONE);
    expect(plan.files.map((file) => file.problem)).toEqual([expect.stringContaining('ID3 tag in front'), 'It is read-only, so it is left alone.', null]);
    const was = [1, 2].map((n) => readFileSync(at(lib, `${n}.flac`)));
    const leave = vi.fn();
    await write(lib.store, lib, NONE, quiet({ leave }));
    expect(leave).toHaveBeenCalledTimes(2);
    expect([1, 2].map((n) => readFileSync(at(lib, `${n}.flac`)))).toEqual(was);
    expect(read(at(lib, '3.flac'))).toContain('ALBUMARTIST=NOFX');
  });

  it('does nothing when files or choices changed since the preview, and leaves what a scan does not know yet', async () => {
    const lib = await withAlbum();
    const { token } = await lib.store.tagger.preview(album(lib), NONE);
    const before = snapshot(lib);
    await expect(lib.store.tagger.write(album(lib), token, { cover: false, clear: true }, quiet())).rejects.toThrow('changed since this preview');
    expect(snapshot(lib)).toEqual(before);
    put(at(lib, '1.flac'), flac(tagsFor(0, { date: '2001' })));
    await expect(lib.store.tagger.write(album(lib), token, NONE, quiet())).rejects.toThrow('changed since this preview');
    expect((await lib.store.tagger.preview(album(lib), NONE)).files[0]!.problem).toContain('changed since the last scan');
  });

  it('never changes a file that shares its bytes with this one, as with a torrent that is still shared', async () => {
    const lib = await withAlbum();
    const shared = path.join(lib.downloads, 'seeding.flac');
    linkSync(at(lib, '1.flac'), shared);
    const before = readFileSync(shared);
    await write(lib.store, lib);
    expect(readFileSync(shared).equals(before)).toBe(true);
    expect(readFileSync(at(lib, '1.flac')).equals(before)).toBe(false);
  });

  it('writes MP3 files too, and what is on no track gets only what is true of the album', async () => {
    const lib = await withAlbum();
    const file = put(at(lib, 'bonus.mp3'), mp3({ title: 'Bonus', artist: 'NOFX', album: 'Drublic', track: 9 }));
    await lib.store.scan();
    const { id } = lib.db.select().from(musicAlbums).get()!;
    lib.db.update(musicFiles).set({ albumId: id }).where(eq(musicFiles.path, file)).run();
    await write(lib.store, lib);
    expect(parseStoredTags(lib.files().find((f) => f.path === file)!.tags)).toMatchObject({ title: 'Bonus', track: 9, album: 'Punk in Drublic', albumArtist: 'NOFX', recordingMbid: null });
  });

  it('stops after the file it is on, goes on past one that is held, and ends when the disk is full', async () => {
    const lib = await withAlbum();
    let done = 0;
    await write(lib.store, lib, NONE, quiet({ done: () => done++, stopping: () => done > 0 }));
    expect(tree(path.join(lib.music, '.offbeat-recycle'))).toHaveLength(1);

    disk.before = (op, file) => op === 'link' && file === at(lib, '2.flac') && fail('EBUSY');
    const leave = vi.fn();
    await write(lib.store, lib, NONE, quiet({ leave, done: () => done++ }));
    expect(leave.mock.calls).toEqual([[at(lib, '2.flac'), expect.stringContaining('nothing was changed')]]);
    expect(done).toBe(2);

    disk.before = (op, file) => op === 'write' && file!.endsWith('.part') && fail('ENOSPC');
    const before = snapshot(lib);
    await expect(write(lib.store, lib)).rejects.toThrow('ENOSPC');
    disk.before = null;
    expect(snapshot(lib)).toEqual(before);
  });

  it('has every file whole, old or new, wherever it fails or is killed', async () => {
    let was: ReturnType<typeof snapshot>;
    const make = async () => {
      const lib = await withAlbum();
      was = snapshot(lib);
      return lib;
    };
    const { broken, killed } = await breaksAnywhere(make, (store, lib) => write(store, lib), {
      ops: ['open', 'write', 'sync', 'mkdir', 'link', 'unlink'],
      check: (lib, when) => {
        const rows = lib.files();
        expect(new Map(rows.map((row) => [row.id, row.path])), when).toEqual(new Map(was.files.map((row) => [row.id, row.path])));
        for (const row of rows) {
          const info = statSync(row.path);
          expect([info.size, Math.trunc(info.mtimeMs)], when).toEqual([row.size, row.modifiedAt]);
          expect(sound(row.path), when).toBe(flacParts(Buffer.from(was.disk.find(([name]) => path.join(lib.base, name!) === row.path)![1]!, 'base64')).sound.toString('base64'));
          // The row says what the file says.
          expect(read(row.path).includes('ALBUMARTIST=NOFX'), when).toBe(parseStoredTags(row.tags).albumArtist === 'NOFX');
        }
        expect(tree(lib.base).filter((name) => name.includes('.part')), when).toEqual([]);
        // Every byte that was there still is, in its place or in the recycle folder.
        expect(snapshot(lib).disk.map(([, bytes]) => bytes), when).toEqual(expect.arrayContaining(was.disk.map(([, bytes]) => bytes)));
        expect(lib.db.select().from(musicTracks).all()).toEqual(was.tracks);
      },
      finished: (lib) => {
        for (const n of [1, 2, 3]) expect(read(at(lib, `${n}.flac`))).toContain('ALBUMARTIST=NOFX');
        expect(tree(path.join(lib.music, '.offbeat-recycle'))).toHaveLength(3);
      },
    });
    expect(broken).toBeGreaterThanOrEqual(20);
    expect(killed).toBeGreaterThanOrEqual(20);
  }, 120_000);
});
