import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { musicArtists, plays } from '../src/db/schema.js';
import type { FileStore } from '../src/music/files.js';
import type { Progress } from '../src/music/file-job.js';
import { flac, put } from './audio-files.js';
import { breaksAnywhere } from './break-anywhere.js';
import { disk, fail } from './broken-disk.js';
import { DRUBLIC, type FakeAlbum, NOFX } from './fake-metadata.js';
import { type Library, snapshot, tagsFor, withAlbum } from './manage-helpers.js';
import { tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

/** A second album, so that a move has something left to do. */
const LONGEST: FakeAlbum = { mbid: '00000000-0000-4000-8000-000000000011', title: 'The Longest Line', artist: NOFX, date: '1992', releases: [{ mbid: '00000000-0000-4000-8000-000000000110', tracks: [{ title: 'The Death of John Smith' }] }] };

/** An album and an EP in one music folder, with covers and a photo of the artist, and another, empty music folder. */
async function withTwoFolders(folder = 'NOFX') {
  const lib = await withAlbum(`${folder}/Drublic`);
  (lib.metadata as unknown as { albums: FakeAlbum[] }).albums.push(LONGEST);
  put(path.join(lib.music, folder, 'Longest', '1.flac'), flac({ title: 'The Death of John Smith', artist: 'NOFX', album: 'The Longest Line', track: 1 }, { fill: 8 }));
  put(path.join(lib.music, folder, 'Longest', 'folder.jpg'), 'ep');
  put(path.join(lib.music, folder, 'artist.jpg'), 'photo');
  await lib.store.scan();
  expect(lib.files().every((file) => file.albumId !== null)).toBe(true);
  const other = path.join(lib.base, 'other');
  mkdirSync(other);
  const to = await lib.store.folders.add(other);
  return { ...lib, other, to };
}
type Two = Awaited<ReturnType<typeof withTwoFolders>>;

const artist = (lib: Library) => lib.db.select().from(musicArtists).get()!;
const quiet = (over: Partial<Progress> = {}): Progress => ({ total: () => undefined, done: () => undefined, leave: () => undefined, stopping: () => false, ...over });
const move = async (store: FileStore, lib: Two, progress = quiet()) => {
  const { token } = await store.mover.preview(artist(lib), lib.to.id);
  await store.mover.move(artist(lib), lib.to.id, token, progress);
};
const NAMES = ['NOFX/Drublic/1.flac', 'NOFX/Drublic/2.flac', 'NOFX/Drublic/3.flac', 'NOFX/Drublic/cover.jpg', 'NOFX/Longest/1.flac', 'NOFX/Longest/folder.jpg', 'NOFX/artist.jpg'];
/** Hard links and renames do not work from one disk to another. */
const twoDisks = (lib: { music: string }) => {
  disk.before = (op, from, to) => {
    if ((op === 'link' || op === 'rename') && from!.startsWith(lib.music) !== to!.startsWith(lib.music)) fail('EXDEV');
  };
};

/** Every row has its file, every album is in one place, and no byte is gone. */
function sound(lib: Two, was: string[]) {
  const rows = lib.files();
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    const info = statSync(row.path);
    expect([row.path, info.size]).toEqual([row.path, row.size]);
    // Going to another disk and back can round the time.
    expect(Math.abs(info.mtimeMs - row.modifiedAt)).toBeLessThan(3);
  }
  expect(new Set(rows.filter((row) => row.path.includes('Drublic')).map((row) => row.path.startsWith(lib.other))).size).toBe(1);
  const files = tree(lib.base);
  expect(files.filter((name) => name.includes('.part'))).toEqual([]);
  expect(files.map((name) => readFileSync(path.join(lib.base, name), 'base64')).sort()).toEqual(was);
}

describe('moving an artist to another music folder', () => {
  it('shows what will move, touching nothing, then moves everything and keeps ids and plays', async () => {
    const lib = await withTwoFolders();
    const before = snapshot(lib);
    const plan = await lib.store.mover.preview(artist(lib), lib.to.id);
    expect(plan).toMatchObject({ to: lib.other, files: 4, beside: 3, there: 0, copies: false, staying: [], problem: null });
    expect(plan.bytes).toBe(NAMES.reduce((sum, name) => sum + statSync(path.join(lib.music, name)).size, 0));
    expect(plan.freeBytes).toBeGreaterThan(0);
    expect(snapshot(lib)).toEqual(before);

    const done = vi.fn();
    const total = vi.fn();
    await lib.store.mover.move(artist(lib), lib.to.id, plan.token, quiet({ done, total }));
    expect([total.mock.calls, done.mock.calls]).toEqual([[[4]], [[3], [1]]]);
    expect(tree(lib.other)).toEqual(NAMES);
    expect(tree(lib.music)).toEqual([]);
    expect(existsSync(path.join(lib.music, 'NOFX'))).toBe(false);
    expect(lib.files().map((file) => file.id).sort()).toEqual(before.files.map((file) => file.id).sort());
    expect(lib.db.select().from(plays).get()!.trackFileId).toBe(lib.played);
    expect(artist(lib).path).toBe(path.join(lib.other, 'NOFX'));
    // A scan has nothing to do, and neither has moving again.
    put(path.join(lib.music, 'x.flac'), flac({ title: 'x' }));
    const files = lib.files();
    await lib.store.scan();
    expect(lib.files().slice(0, -1).length + 1).toBe(files.length + 1);
    expect(lib.files()).toEqual(expect.arrayContaining(files));
    expect(await lib.store.mover.preview(artist(lib), lib.to.id)).toMatchObject({ files: 0, there: 4 });
  });

  it('uses the folder the artist has there already', async () => {
    const lib = await withTwoFolders('Fat Mike');
    put(path.join(lib.other, 'nofx (band)', 'Live', '1.flac'), flac(tagsFor(0), { fill: 30 }));
    await lib.store.scan();
    expect(lib.files().filter((file) => file.path.startsWith(lib.other))).toHaveLength(1);
    await move(lib.store, lib);
    expect(tree(lib.other)).toEqual([...NAMES.map((name) => name.replace('NOFX', 'nofx (band)')), 'nofx (band)/Live/1.flac'].sort());
    expect(artist(lib).path).toBe(path.join(lib.other, 'nofx (band)'));

    const alone = await withTwoFolders('Fat Mike');
    await move(alone.store, alone);
    expect(tree(alone.other)).toEqual(NAMES.map((name) => name.replace('NOFX', 'Fat Mike')));
    // New albums go beside the others.
    expect(artist(alone).path).toBe(path.join(alone.other, 'Fat Mike'));
  });

  it('never takes a name that is used, and keeps the cover with the music that stays', async () => {
    const lib = await withTwoFolders();
    const stray = put(path.join(lib.other, 'NOFX', 'Drublic', '2.flac'), 'someone put this here');
    const plan = await lib.store.mover.preview(artist(lib), lib.to.id);
    expect(plan).toMatchObject({ files: 3, beside: 1, staying: [{ path: path.join(lib.music, 'NOFX', 'Drublic', '2.flac'), problem: 'Another file already has this name there.' }] });
    const leave = vi.fn();
    await move(lib.store, lib, quiet({ leave }));
    expect(leave).toHaveBeenCalledOnce();
    expect(readFileSync(stray, 'utf8')).toBe('someone put this here');
    expect(tree(lib.music)).toEqual(['NOFX/Drublic/2.flac', 'NOFX/Drublic/cover.jpg', 'NOFX/artist.jpg']);
  });

  it('does nothing when files changed since the preview, or there is no room', async () => {
    const lib = await withTwoFolders();
    const { token } = await lib.store.mover.preview(artist(lib), lib.to.id);
    put(path.join(lib.music, 'NOFX', 'Drublic', 'lyrics.txt'), 'la');
    const before = snapshot(lib);
    await expect(lib.store.mover.move(artist(lib), lib.to.id, token, quiet())).rejects.toThrow('changed since this preview');
    expect(snapshot(lib)).toEqual(before);
    await expect(lib.store.mover.preview(artist(lib), 99)).rejects.toThrow('no longer in the list');
  });

  it('checks a copy byte for byte before the original goes', async () => {
    const lib = await withTwoFolders();
    twoDisks(lib);
    // A disk that reports success and stores something else.
    disk.after = (op, _from, to) => {
      if (op !== 'copyFile') return;
      const bytes = readFileSync(to!);
      bytes[bytes.length - 1]! ^= 1;
      writeFileSync(to!, bytes);
    };
    const was = snapshot(lib);
    await expect(move(lib.store, lib)).rejects.toThrow();
    disk.after = null;
    expect(snapshot(lib).disk).toEqual(was.disk);
    expect(snapshot(lib).files).toEqual(was.files);
  });

  it('stops after the album it is on, and carries on when asked again', async () => {
    const lib = await withTwoFolders();
    let moved = 0;
    await move(lib.store, lib, quiet({ done: (n) => (moved += n), stopping: () => moved > 0 }));
    expect(tree(lib.other)).toEqual(NAMES.slice(0, 4));
    expect(tree(lib.music)).toEqual(NAMES.slice(4));
    await move(lib.store, lib);
    expect(tree(lib.other)).toEqual(NAMES);
  });

  for (const across of [false, true]) {
    it(`leaves whole albums in one place wherever it fails or is killed${across ? ', on another disk' : ''}`, async () => {
      let was: string[] = [];
      let music = '';
      const make = async () => {
        const lib = await withTwoFolders();
        music = lib.music;
        was = tree(lib.base).map((name) => readFileSync(path.join(lib.base, name), 'base64')).sort();
        return lib;
      };
      const { broken, killed } = await breaksAnywhere(make, (store, lib) => move(store, lib), {
        ops: across ? ['mkdir', 'copyFile', 'link', 'unlink'] : ['mkdir', 'link', 'unlink'],
        before: () => (across ? twoDisks({ music }) : (disk.before = null)),
        check: (lib) => sound(lib, was),
        finished: (lib) => expect(tree(lib.other)).toEqual(NAMES),
      });
      expect(broken).toBeGreaterThanOrEqual(12);
      expect(killed).toBeGreaterThanOrEqual(12);
    }, 120_000);
  }
});

describe('long changes', () => {
  it('run one at a time, and say how they ended', async () => {
    const { store } = await withAlbum();
    let go = () => undefined as void;
    const first = store.jobs.start('move', NOFX.mbid, async (progress) => {
      progress.total(3);
      progress.leave('/a', 'No');
      await new Promise<void>((resolve) => (go = resolve));
      progress.done(1);
    });
    expect(first).toMatchObject({ state: 'running', total: 3, done: 1, leftOut: 1 });
    expect(() => store.jobs.start('move', 'x', async () => undefined)).toThrow('still busy');
    store.jobs.stop();
    go();
    await store.jobs.finished();
    expect(store.jobs.current()).toMatchObject({ state: 'stopped', done: 2, left: [{ path: '/a', problem: 'No' }] });
    store.jobs.start('tags', DRUBLIC.mbid, async () => fail('ENOSPC'));
    await store.jobs.finished();
    expect(store.jobs.current()).toMatchObject({ state: 'failed', error: expect.stringContaining('The disk is full') });
  });
});

