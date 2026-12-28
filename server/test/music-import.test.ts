import { eq } from 'drizzle-orm';
import type * as Fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays, users } from '../src/db/schema.js';
import { saveLibraryOptions, loadLibraryOptions } from '../src/music/options.js';
import { type TestTags, flac, mp3, put } from './audio-files.js';
import { DRUBLIC, WALL } from './fake-metadata.js';
import { library, tempFolder, tree } from './music-helpers.js';

/** Makes a disk operation fail, or act, when a test says so. */
const disk = vi.hoisted(() => ({ before: null as ((op: string, ...paths: string[]) => void) | null, after: null as ((op: string, ...paths: string[]) => void) | null }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof Fs>();
  const wrap = (op: 'copyFile' | 'link' | 'rename' | 'unlink' | 'mkdir' | 'access' | 'statfs') => async (...args: unknown[]) => {
    const paths = args.filter((a) => typeof a === 'string');
    disk.before?.(op, ...paths);
    const result = await (real[op] as (...a: unknown[]) => Promise<unknown>)(...args);
    disk.after?.(op, ...paths);
    return result;
  };
  const mocked = { ...real, ...Object.fromEntries((['copyFile', 'link', 'rename', 'unlink', 'mkdir', 'access', 'statfs'] as const).map((op) => [op, wrap(op)])) };
  return { ...mocked, default: mocked };
});
afterEach(() => {
  disk.before = null;
  disk.after = null;
});
const fail = (code: string) => {
  throw Object.assign(new Error(code), { code });
};

const TITLES = ['Linoleum', 'Leave It Alone', 'Dig'];
const TARGETS = ['01 - Linoleum', '02 - Leave It Alone', '03 - Dig'].map((name) => `NOFX/Punk in Drublic (1994)/${name}`);
const tagsFor = (i: number, more: TestTags = {}): TestTags => ({ title: TITLES[i], artist: 'NOFX', album: 'Punk in Drublic', track: i + 1, ...more });

type Library = Awaited<ReturnType<typeof library>>;
function putDownload(lib: Library, name = 'NOFX-Punk', make: (i: number) => Buffer = (i) => flac(tagsFor(i)), ext = 'flac') {
  const folder = path.join(lib.downloads, name);
  TITLES.forEach((_, i) => put(path.join(folder, `${i + 1}.${ext}`), make(i)));
  return folder;
}
const importIt = (lib: Library, folder: string, more: object = {}) => lib.store.importDownload({ path: folder, albumMbid: DRUBLIC.mbid, quality: 'lossless', ...more });

/** A library that already holds the album as low quality MP3s. */
async function withOldAlbum() {
  const lib = await library();
  TITLES.forEach((_, i) => put(path.join(lib.music, 'NOFX', 'Drublic', `${i + 1}.mp3`), mp3(tagsFor(i), { kbps: 128 })));
  await lib.store.scan();
  expect(Object.values(lib.linked())).toEqual([1, 2, 3].map((n) => `NOFX/Drublic/${n}.mp3`));
  return lib;
}
/** Everything that must survive a failed import: files with their bytes, and rows. */
const snapshot = (lib: Library) => ({
  music: tree(lib.music).map((name) => [name, readFileSync(path.join(lib.music, name)).toString('base64')]),
  downloads: tree(lib.downloads),
  files: lib.files(),
  linked: lib.linked(),
  release: lib.db.select().from(musicAlbums).get()?.releaseMbid,
});

describe('importing a download', () => {
  it('names and links the files, brings the cover, and cleans up the download', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    put(path.join(folder, 'Scans', 'Folder.JPG'), 'cover bytes');
    put(path.join(folder, 'Scans', 'back.jpg'), 'a much bigger back cover');
    put(path.join(folder, 'release.nfo'), 'nfo');
    const neighbour = put(path.join(lib.downloads, 'other', '1.flac'), 'x');
    expect(await importIt(lib, folder)).toEqual({ status: 'imported', files: 3, upgraded: false });
    expect(tree(lib.music)).toEqual([...TARGETS.map((t) => `${t}.flac`), 'NOFX/Punk in Drublic (1994)/cover.jpg']);
    expect(readFileSync(path.join(lib.music, 'NOFX/Punk in Drublic (1994)/cover.jpg'), 'utf8')).toBe('cover bytes');
    expect(Object.values(lib.linked())).toEqual(TARGETS.map((t) => `${t}.flac`));
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(neighbour)).toBe(true);
    expect(lib.files()[0]).toMatchObject({ quality: 'lossless', size: flac(tagsFor(0)).length, modifiedAt: Math.trunc(statSync(path.join(lib.music, `${TARGETS[0]}.flac`)).mtimeMs) });
    expect(lib.db.select().from(musicArtists).get()!.path).toBe(path.join(lib.music, 'NOFX'));
    // The next scan has nothing to do.
    const before = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(before);
  });

  it('finds the download where SABnzbd says, through the mapping, and only inside it', async () => {
    const lib = await library();
    putDownload(lib, 'music/NOFX-Punk');
    expect(await importIt(lib, '/complete/music/NOFX-Punk')).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('set both paths for it in Settings, Integrations')] });
    const mapped = { pathMap: { remote: '/complete', local: lib.downloads } };
    for (const bad of ['/elsewhere/NOFX-Punk', '/complete/../music', '/complete']) {
      expect(await importIt(lib, bad, mapped)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('not inside /complete')] });
    }
    const outside = tempFolder();
    put(path.join(outside, '1.flac'), flac(tagsFor(0)));
    symlinkSync(outside, path.join(lib.downloads, 'link'), 'junction');
    expect(await importIt(lib, '/complete/link', mapped)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('leads outside')] });
    expect(await importIt(lib, '/complete/music/NOFX-Punk', mapped)).toMatchObject({ status: 'imported', files: 3 });
    // Asked again after a restart, the same path is known as done, whatever the mapping.
    expect(await importIt(lib, '/complete/music/NOFX-Punk', mapped)).toMatchObject({ status: 'imported', files: 3 });
    expect(await importIt(lib, '/complete/music/NOFX-Punk')).toMatchObject({ status: 'imported', files: 3 });
    expect(tree(outside)).toEqual(['1.flac']);
  });

  it('refuses to import from, or clean up, the music folder itself', async () => {
    const lib = await withOldAlbum();
    const before = snapshot(lib);
    for (const folder of [lib.music, path.join(lib.music, 'NOFX'), lib.base]) {
      expect(await importIt(lib, folder, { force: true })).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('music folder')] });
    }
    expect(snapshot(lib)).toEqual(before);
  });

  it('handles two discs, and a single file', async () => {
    const lib = await library();
    const folder = path.join(lib.downloads, 'wall');
    WALL.releases[0]!.tracks.forEach((t, i) => put(path.join(folder, `CD${t.disc}`, `0${(i % 2) + 1} - ${t.title.replace('?', '')}.flac`), flac()));
    expect(await lib.store.importDownload({ path: folder, albumMbid: WALL.mbid, quality: 'lossless' })).toMatchObject({ status: 'imported', files: 4 });
    expect(tree(lib.music)).toEqual(['101 - In the Flesh', '102 - The Thin Ice', '201 - Hey You', '202 - Is There Anybody Out There'].map((n) => `Pink Floyd/The Wall (1979)/${n}.flac`));

    const single = put(path.join(lib.downloads, 'one.flac'), flac(tagsFor(0)));
    const other = put(path.join(lib.downloads, 'keep.nfo'), 'x');
    expect(await importIt(lib, single, { force: true })).toMatchObject({ status: 'imported', files: 1 });
    expect(existsSync(single)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('uses the folder the artist already has', async () => {
    const lib = await library();
    WALL.releases[0]!.tracks.forEach((t, i) => put(path.join(lib.music, 'Floyd, Pink', 'Wall', `${i}.flac`), flac({ title: t.title, artist: 'Pink Floyd', album: 'The Wall', disc: t.disc, track: (i % 2) + 1 })));
    await lib.store.scan();
    const folder = path.join(lib.downloads, 'wall');
    WALL.releases[0]!.tracks.forEach((t, i) => put(path.join(folder, `${i}.flac`), flac({ title: t.title, disc: t.disc, track: (i % 2) + 1 }, { fill: 9 })));
    expect(await lib.store.importDownload({ path: folder, albumMbid: WALL.mbid, quality: 'lossless', force: true })).toMatchObject({ status: 'imported' });
    expect(tree(lib.music).filter((f) => !f.startsWith('.')).every((f) => f.startsWith('Floyd, Pink/The Wall (1979)/'))).toBe(true);
  });

  it('switches to the edition the files are, and goes back when they are not imported', async () => {
    const lib = await library();
    const deluxe = DRUBLIC.releases[1]!;
    const folder = path.join(lib.downloads, 'deluxe');
    deluxe.tracks.forEach((t, i) => put(path.join(folder, `${i}.flac`), flac({ title: t.title, track: i + 1, release: deluxe.mbid })));
    disk.before = (op) => op === 'copyFile' && fail('ENOSPC');
    expect(await importIt(lib, folder)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('The disk is full')] });
    expect(lib.db.select().from(musicAlbums).get()!.releaseMbid).toBe(DRUBLIC.releases[0]!.mbid);
    disk.before = null;
    expect(await importIt(lib, folder)).toEqual({ status: 'imported', files: 5, upgraded: false });
    expect(lib.db.select().from(musicTracks).all()).toHaveLength(5);
  });
});

describe('a poor match', () => {
  const reasonsOf = async (lib: Library, folder: string, more: object = {}) => {
    const before = snapshot(lib);
    const result = await importIt(lib, folder, more);
    expect(result.status).toBe('blocked');
    const after = snapshot(lib);
    expect({ ...after, release: null, linked: null }).toEqual({ ...before, release: null, linked: null });
    return result.status === 'blocked' ? result.reasons.join(' ') : '';
  };

  it('is blocked with plain reasons, and changes nothing', async () => {
    const lib = await library();
    const two = putDownload(lib, 'two');
    rmSync(path.join(two, '3.flac'));
    expect(await reasonsOf(lib, two)).toBe('1 of the 3 tracks is missing: Dig.');

    const other = putDownload(lib, 'other', (i) => flac({ title: `Song ${i}`, album: 'Ribbed', artist: 'NOFX', track: i + 5 }));
    expect(await reasonsOf(lib, other)).toMatch(/3 of the 3 tracks are missing.*3 of the 3 files are not on this album.*The files say they are Ribbed by NOFX/);

    const live = putDownload(lib, 'live', (i) => flac(tagsFor(i), { seconds: 60 }));
    expect(await reasonsOf(lib, live)).toContain('different length');

    const fake = putDownload(lib, 'fake', (i) => mp3(tagsFor(i), { kbps: 128 }), 'mp3');
    expect(await reasonsOf(lib, fake)).toBe('It was listed as Lossless, but the files are Lossy.');

    expect(await reasonsOf(lib, path.dirname(put(path.join(lib.downloads, 'video', 'a.mkv'), 'x')))).toBe('There is no music in this download.');
  });

  it('is imported with force, except when files are broken', async () => {
    const lib = await library();
    const other = putDownload(lib, 'other', (i) => flac({ title: `Song ${i}`, album: 'Ribbed', track: i + 5 }));
    expect(await importIt(lib, other, { force: true })).toEqual({ status: 'imported', files: 3, upgraded: false });
    expect(Object.values(lib.linked())).toEqual(TARGETS.map((t) => `${t}.flac`));

    const broken = putDownload(lib, 'broken');
    put(path.join(broken, '2.flac'), 'garbage');
    expect(await reasonsOf(lib, broken, { force: true })).toBe('2.flac is damaged or not really audio.');
  });

  it('keeps a bonus track with the album, without a place on its track list', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    put(path.join(folder, '4.flac'), flac({ title: 'Bonus', track: 4 }));
    expect(await importIt(lib, folder)).toMatchObject({ status: 'imported', files: 4 });
    expect(tree(lib.music)).toContain('NOFX/Punk in Drublic (1994)/04 - Bonus.flac');
    expect(lib.store.scanStatus()).toMatchObject({ matched: 4, unmatched: 0 });
  });

  it('says when MusicBrainz, the music folder, or room is missing', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    lib.metadata.down = true;
    expect(await reasonsOf(lib, folder)).toContain('could not be loaded from MusicBrainz');
    lib.metadata.down = false;
    disk.before = (op) => op === 'access' && fail('EROFS');
    expect(await reasonsOf(lib, folder)).toBe(`Offbeat cannot add music to ${lib.music}. It is mounted read-only.`);
    disk.before = (op) => op === 'access' && fail('EACCES');
    expect(await reasonsOf(lib, folder)).toContain('PUID and PGID');
    disk.before = null;
    lib.store.folders.remove(lib.root.id);
    expect((await importIt(lib, folder)) as object).toEqual({ status: 'blocked', reasons: ['Add a music folder in Settings, Library first.'] });
  });

  it('does not fill the empty mount point of a disk that is away', async () => {
    const lib = await withOldAlbum();
    rmSync(lib.music, { recursive: true });
    mkdirSync(lib.music);
    const result = await importIt(lib, putDownload(lib));
    expect(result).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('Check that its disk is mounted')] });
    expect(tree(lib.music)).toEqual([]);
  });
});

describe('upgrading', () => {
  const recycled = (lib: Library) => tree(lib.music).filter((f) => f.startsWith('.offbeat-recycle/')).map((f) => f.split('/').slice(2).join('/'));

  it('moves the old files to the recycle folder, and plays follow to the new ones', async () => {
    const lib = await withOldAlbum();
    const user = lib.db.insert(users).values({ username: 'sam', passwordHash: 'x' }).returning().get();
    const old = lib.files()[0]!;
    lib.db.insert(plays).values({ userId: user.id, trackFileId: old.id, title: 'Linoleum', artistName: 'NOFX', albumTitle: 'x', mimeType: 'audio/mpeg', playedAt: new Date() }).run();
    expect(await importIt(lib, putDownload(lib))).toEqual({ status: 'imported', files: 3, upgraded: true });
    expect(Object.values(lib.linked())).toEqual(TARGETS.map((t) => `${t}.flac`));
    expect(recycled(lib)).toEqual([1, 2, 3].map((n) => `NOFX/Drublic/${n}.mp3`));
    expect(existsSync(path.join(lib.music, 'NOFX', 'Drublic'))).toBe(false);
    const now = lib.files().find((f) => f.path.includes('01 - '))!;
    expect(lib.files()).toHaveLength(3);
    expect(lib.db.select().from(plays).get()).toMatchObject({ trackFileId: now.id, mimeType: 'audio/flac' });
  });

  it('uses the recycle folder from Settings, on another disk too', async () => {
    const lib = await withOldAlbum();
    const bin = path.join(lib.base, 'bin');
    saveLibraryOptions(lib.settings, { ...loadLibraryOptions(lib.settings), recycleFolder: bin });
    disk.before = (op, from, to) => {
      if ((op === 'link' || op === 'rename') && from!.startsWith(lib.music) !== to!.startsWith(lib.music)) fail('EXDEV');
    };
    expect(await importIt(lib, putDownload(lib))).toMatchObject({ status: 'imported', upgraded: true });
    expect(tree(bin).map((f) => f.split('/').slice(1).join('/'))).toEqual([1, 2, 3].map((n) => `NOFX/Drublic/${n}.mp3`));
    expect(tree(lib.music)).toEqual(TARGETS.map((t) => `${t}.flac`));
  });

  it('keeps what is as good or better, unless forced', async () => {
    const lib = await library();
    await importIt(lib, putDownload(lib));
    const before = snapshot(lib);
    const again = putDownload(lib, 'again', (i) => flac(tagsFor(i), { fill: 7 }));
    const worse = putDownload(lib, 'worse', (i) => mp3(tagsFor(i)), 'mp3');
    for (const folder of [again, worse]) {
      expect(await importIt(lib, folder, { quality: 'unknown' })).toEqual({ status: 'blocked', reasons: ['What the library has is already as good as this download.'] });
    }
    expect({ ...snapshot(lib), downloads: null }).toEqual({ ...before, downloads: null });

    // The new files take the same names, so the old ones must be out of the way first.
    expect(await importIt(lib, again, { force: true })).toEqual({ status: 'imported', files: 3, upgraded: true });
    expect(recycled(lib)).toEqual(TARGETS.map((t) => `${t}.flac`));
    expect(tree(lib.music)).toEqual(expect.arrayContaining(TARGETS.map((t) => `${t}.flac`)));
  });

  it('never overwrites a file it does not know', async () => {
    const lib = await library();
    const stray = put(path.join(lib.music, `${TARGETS[0]}.flac`), 'someone put this here');
    expect(await importIt(lib, putDownload(lib))).toMatchObject({ status: 'imported', files: 3 });
    expect(readFileSync(stray, 'utf8')).toBe('someone put this here');
    expect(lib.linked().Linoleum).toBe(`${TARGETS[0]} (2).flac`);
  });

  it('works on disks without hard links, still without overwriting', async () => {
    const lib = await library();
    const stray = put(path.join(lib.music, `${TARGETS[0]}.flac`), 'someone put this here');
    disk.before = (op) => op === 'link' && fail('EPERM');
    expect(await importIt(lib, putDownload(lib))).toMatchObject({ status: 'imported', files: 3 });
    expect(readFileSync(stray, 'utf8')).toBe('someone put this here');
    expect(tree(lib.music)).toHaveLength(4);
  });

  it('recycles files on request, all or none', async () => {
    const lib = await withOldAlbum();
    const before = snapshot(lib);
    const ids = lib.files().map((f) => f.id);
    let links = 0;
    disk.before = (op) => op === 'link' && ++links === 3 && fail('EIO');
    await expect(lib.store.recycle(ids)).rejects.toThrow('nothing was replaced');
    disk.before = null;
    expect(snapshot(lib)).toEqual(before);
    await lib.store.recycle(ids);
    expect(lib.files()).toEqual([]);
    expect(recycled(lib)).toHaveLength(3);
  });
});

describe('a failure halfway', () => {
  /** Runs an upgrade that fails, and expects library, rows, and download to be as they were. */
  async function failing(arrange: (lib: Library) => void) {
    const lib = await withOldAlbum();
    const folder = putDownload(lib);
    const before = snapshot(lib);
    arrange(lib);
    const result = await importIt(lib, folder);
    disk.before = null;
    disk.after = null;
    expect(result.status).toBe('blocked');
    expect(snapshot(lib)).toEqual(before);
    // And once the trouble is over, it simply works.
    expect(await importIt(lib, folder)).toEqual({ status: 'imported', files: 3, upgraded: true });
    return result;
  }
  const nth = (op: string, n: number, act: () => void) => {
    let seen = 0;
    return (now: string) => {
      if (now === op && ++seen === n) act();
    };
  };

  it.each(['ENOSPC', 'EACCES', 'EIO'])('copying the last file fails with %s', async (code) => {
    await failing(() => (disk.before = nth('copyFile', 3, () => fail(code))));
  });

  it('a copy comes out short', async () => {
    const result = await failing(() => {
      disk.after = (op, _from, to) => {
        if (op === 'copyFile') put(to!, 'short');
      };
    });
    expect(result).toEqual({ status: 'blocked', reasons: ['1.flac did not copy completely. Nothing was changed.'] });
  });

  // Recycling and placing take turns: link 1 recycles the first old file, link 2 places the first new one.
  it.each([1, 2, 3, 4, 5, 6])('step %i of swapping fails', async (step) => {
    await failing(() => (disk.before = nth('link', step, () => fail('EIO'))));
  });

  it.each([1, 2, 3, 4])('letting go of an old name fails at step %i', async (step) => {
    await failing(() => (disk.before = nth('unlink', step, () => fail('EIO'))));
  });

  it('the recycle folder cannot be made', async () => {
    const result = await failing(() => {
      disk.before = (op, at) => op === 'mkdir' && at!.includes('.offbeat-recycle') && fail('EACCES');
    });
    expect(result).toMatchObject({ reasons: [expect.stringMatching(/could not be moved to the recycle folder .* nothing was replaced/)] });
  });

  it('the database refuses', async () => {
    await failing((lib) => {
      lib.db.$client.exec("create trigger no before insert on music_files begin select raise(abort, 'no'); end");
      let links = 0;
      // Gone again for the retry, but only after the import has failed on it.
      disk.after = (op) => {
        if (op === 'link' && ++links === 7) lib.db.$client.exec('drop trigger no');
      };
    });
  });

  it('cleaning up fails: the import still counts', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    disk.before = (op, at) => op === 'unlink' && at!.startsWith(lib.downloads) && fail('EROFS');
    expect(await importIt(lib, folder)).toMatchObject({ status: 'imported', files: 3 });
    expect(tree(lib.downloads)).toHaveLength(3);
    expect(lib.log.warn).toHaveBeenCalled();
  });

  it('leaves files alone that were not part of the import', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    put(path.join(folder, 'bonus.zip'), 'x');
    disk.after = (op) => {
      if (op === 'copyFile') put(path.join(folder, 'late', 'new.flac'), 'arrived meanwhile');
    };
    expect(await importIt(lib, folder)).toMatchObject({ status: 'imported' });
    expect(tree(folder)).toEqual(['bonus.zip', 'late/new.flac']);
  });
});

describe('importing again after Offbeat was stopped halfway', () => {
  /** Lets an import run until the given disk step, then freezes it for good, as a kill would. */
  async function killedAt(lib: Library, folder: string, op: string, n: number) {
    let seen = 0;
    const { FileStore } = await import('../src/music/files.js');
    const dying = new FileStore(lib.db, lib.settings, lib.metadata, lib.log as never, { scanEveryMs: null });
    await new Promise<void>((resolve) => {
      disk.after = (now) => {
        if (now !== op || ++seen !== n) return;
        disk.before = () => {
          resolve();
          throw new Error('dead');
        };
        resolve();
      };
      void frozen(dying, folder);
    });
  }
  /** Undo steps must not run in a killed process, so they are taken out. */
  function frozen(store: Library['store'], folder: string) {
    const importer = (store as unknown as { importer: { takeBack: () => Promise<void> } }).importer;
    importer.takeBack = () => new Promise(() => undefined);
    return store.importDownload({ path: folder, albumMbid: DRUBLIC.mbid, quality: 'lossless' });
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  // copyFile: only temporary files. link: old files recycled and new ones placed, but nothing recorded.
  it.each([
    ['copyFile', 1],
    ['copyFile', 3],
    ['link', 1],
    ['link', 2],
    ['link', 4],
    ['link', 6],
  ])('at %s %i, with and without a scan in between', async (op, n) => {
    for (const scan of [false, true]) {
      const lib = await withOldAlbum();
      const folder = putDownload(lib);
      await killedAt(lib, folder, op, n);
      await settle();
      disk.before = null;
      disk.after = null;
      if (scan) await lib.store.scan();
      expect(await importIt(lib, folder)).toMatchObject({ status: 'imported', files: 3 });
      expect(Object.values(lib.linked())).toEqual(TARGETS.map((t) => `${t}.flac`));
      const all = tree(lib.music);
      expect(all.filter((f) => f.endsWith('.flac'))).toEqual(TARGETS.map((t) => `${t}.flac`));
      expect(all.filter((f) => f.endsWith('.part'))).toEqual([]);
      // Every old file is still somewhere, and nothing new was recycled.
      expect(new Set(all.filter((f) => f.endsWith('.mp3')).map((f) => path.basename(f, '.mp3')[0]))).toEqual(new Set(['1', '2', '3']));
      expect(lib.files().filter((f) => f.path.endsWith('.flac'))).toHaveLength(3);
      expect(existsSync(folder)).toBe(false);
    }
  });

  it('answers the same when the library has it all and the download is partly or wholly gone', async () => {
    const lib = await withOldAlbum();
    const folder = putDownload(lib);
    put(path.join(folder, 'cover.jpg'), 'cover');
    let gone = 0;
    // Killed while cleaning up, after the first file.
    disk.before = (op, at) => op === 'unlink' && at!.startsWith(lib.downloads) && ++gone > 1 && fail('EIO');
    const first = await importIt(lib, folder);
    disk.before = null;
    expect(first).toEqual({ status: 'imported', files: 3, upgraded: true });
    expect(tree(folder)).toEqual(['2.flac', '3.flac', 'cover.jpg']);
    const files = lib.files();

    expect(await importIt(lib, folder)).toEqual(first);
    expect(existsSync(folder)).toBe(false);
    expect(await importIt(lib, folder)).toEqual(first);
    expect(lib.files()).toEqual(files);
    expect(tree(lib.music).filter((f) => f.endsWith('.flac'))).toHaveLength(3);
  });

  it('is not fooled by a new download in the same place, or by files removed since', async () => {
    const lib = await library();
    const folder = putDownload(lib);
    await importIt(lib, folder);
    putDownload(lib, 'NOFX-Punk', (i) => flac(tagsFor(i), { bits: 24, fill: 3 }));
    expect(await importIt(lib, folder, { quality: 'lossless-hires', force: true })).toEqual({ status: 'imported', files: 3, upgraded: true });
    expect(lib.files().every((f) => f.quality === 'lossless-hires')).toBe(true);

    lib.db.delete(musicFiles).where(eq(musicFiles.id, lib.files()[0]!.id)).run();
    expect(await importIt(lib, folder)).toMatchObject({ status: 'blocked', reasons: [expect.stringContaining('cannot find')] });
  });
});
