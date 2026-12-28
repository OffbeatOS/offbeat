import { linkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FileStore } from '../src/music/files.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { parseStoredTags } from '../src/music/tags.js';
import { flac, mp3, put } from './audio-files.js';
import { disk, fail, failAt, killedAt } from './broken-disk.js';
import { DRUBLIC } from './fake-metadata.js';
import { type Library, TITLES, snapshot, tagsFor, withAlbum } from './manage-helpers.js';
import { library, tree } from './music-helpers.js';
import { commentList, flacParts, id3Parts } from './tag-files.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xd, 0xa, 0x1a, 0xa, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 40, 0, 0, 0, 30]), Buffer.alloc(200, 3)]);
const turnOn = (lib: Library, writeCovers = true) => saveLibraryOptions(lib.settings, { ...loadLibraryOptions(lib.settings), writeTags: true, writeCovers });
/** Better files than the library can have, so they replace what is there. */
const bytesOf = (i: number) => flac(tagsFor(i), { fill: 100 + i, bits: 24 });
function putDownload(lib: Library, make: (i: number) => Buffer = bytesOf, ext = 'flac') {
  const folder = path.join(lib.downloads, 'NOFX-Punk');
  TITLES.forEach((_, i) => put(path.join(folder, `${i + 1}.${ext}`), make(i)));
  return folder;
}
const importIt = (store: FileStore, lib: Library, more: object = {}) => store.importDownload({ path: path.join(lib.downloads, 'NOFX-Punk'), title: 'NOFX-Punk', albumMbid: DRUBLIC.mbid, quality: 'lossless', force: true, ...more });
const read = (file: string) => commentList(flacParts(readFileSync(file)).blocks.find((b) => b.type === 4)!.body);
const sound = (bytes: Buffer) => flacParts(bytes).sound.toString('base64');

describe('tags on import', () => {
  it('are not written unless Settings says so', async () => {
    const lib = await library();
    putDownload(lib);
    expect(await importIt(lib.store, lib)).toMatchObject({ status: 'imported', files: 3 });
    expect(lib.files().map((file) => readFileSync(file.path))).toEqual(TITLES.map((_, i) => bytesOf(i)));
  });

  it('are written to the copy, with a cover, and a file still shared by a torrent client stays the same', async () => {
    const fetchCover = vi.fn(async () => ({ body: PNG }));
    const lib = await library({ fetchCover });
    turnOn(lib);
    const folder = putDownload(lib);
    const shared = path.join(lib.base, 'seeding.flac');
    linkSync(path.join(folder, '1.flac'), shared);
    expect(await importIt(lib.store, lib)).toEqual({ status: 'imported', files: 3, upgraded: false });
    expect(readFileSync(shared).equals(bytesOf(0))).toBe(true);
    expect(fetchCover).toHaveBeenCalledOnce();
    for (const [i, file] of lib.files().entries()) {
      const bytes = readFileSync(file.path);
      expect(sound(bytes)).toBe(sound(bytesOf(i)));
      expect(bytes.includes(PNG)).toBe(true);
      expect(read(file.path)).toContain(`MUSICBRAINZ_RELEASEGROUPID=${DRUBLIC.mbid}`);
      expect(parseStoredTags(file.tags)).toMatchObject({ albumArtist: 'NOFX', track: i + 1, trackTotal: 3 });
    }
    // Nothing for a scan or for writing by hand to add.
    const files = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(files);
  });

  it('leave covers out when asked, prefer the one in the download, and never fail an import when there is none', async () => {
    const fetchCover = vi.fn(async () => Promise.reject(new Error('offline')));
    for (const [covers, beside] of [[false, true], [true, true], [true, false]] as const) {
      const lib = await library({ fetchCover });
      turnOn(lib, covers);
      const folder = putDownload(lib);
      if (beside) put(path.join(folder, 'cover.png'), PNG);
      expect(await importIt(lib.store, lib)).toMatchObject({ status: 'imported' });
      expect(readFileSync(lib.files()[0]!.path).includes(PNG)).toBe(covers && beside);
      expect(read(lib.files()[0]!.path)).toContain('ALBUMARTIST=NOFX');
    }
    expect(fetchCover).toHaveBeenCalledOnce();
  });

  it('are written to MP3 files too', async () => {
    const lib = await library();
    turnOn(lib);
    putDownload(lib, (i) => mp3(tagsFor(i)), 'mp3');
    expect(await importIt(lib.store, lib)).toMatchObject({ status: 'imported' });
    expect(id3Parts(readFileSync(lib.files()[0]!.path)).frames.map((f) => f.id)).toContain('TPE2');
  });

  it('are left out for a file that is out of the ordinary or does not come out right, which is imported as it is', async () => {
    const lib = await library();
    turnOn(lib);
    const odd = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), bytesOf(0)]);
    putDownload(lib, (i) => (i ? bytesOf(i) : odd));
    let spoiled = 0;
    disk.after = (op, file) => {
      // The second file, once.
      if (op !== 'sync' || !file!.endsWith('.part')) return;
      const bytes = readFileSync(file!);
      if (!bytes.includes('ALBUMARTIST') || spoiled++) return;
      bytes[bytes.length - 3]! ^= 1;
      put(file!, bytes);
    };
    expect(await importIt(lib.store, lib)).toMatchObject({ status: 'imported', files: 3 });
    expect(spoiled).toBeGreaterThan(1);
    const [first, second, third] = lib.files().map((file) => readFileSync(file.path));
    expect(first!.equals(odd)).toBe(true);
    expect(second!.equals(bytesOf(1))).toBe(true);
    expect(third!.includes('ALBUMARTIST=NOFX')).toBe(true);
    expect(tree(lib.music).filter((name) => name.endsWith('.part'))).toEqual([]);
  });

  it('say plainly when the disk is full, and change nothing', async () => {
    const lib = await withAlbum();
    turnOn(lib);
    putDownload(lib);
    const before = snapshot(lib);
    disk.before = (op, file) => op === 'write' && file!.endsWith('.part') && fail('ENOSPC');
    expect(await importIt(lib.store, lib)).toEqual({ status: 'blocked', reasons: [expect.stringContaining('could not be copied into the library')] });
    disk.before = null;
    expect(snapshot(lib)).toEqual(before);
  });

  it('leave the library as it was, or done, wherever an upgrade fails or is killed', async () => {
    const make = async () => {
      const lib = await withAlbum('NOFX/Punk in Drublic (1994)');
      turnOn(lib);
      putDownload(lib);
      return lib;
    };
    const done = (lib: Library, when: string) => {
      expect(lib.files(), when).toHaveLength(3);
      for (const file of lib.files()) expect(read(file.path), when).toContain('ALBUMARTIST=NOFX');
      expect(lib.files().map((file) => sound(readFileSync(file.path))).sort(), when).toEqual(TITLES.map((_, i) => sound(bytesOf(i))).sort());
      expect(tree(lib.base).filter((name) => name.includes('.part')), when).toEqual([]);
      expect(tree(path.join(lib.music, '.offbeat-recycle')), when).toHaveLength(3);
    };
    let broken = 0;
    let killed = 0;
    for (const op of ['open', 'write', 'sync', 'mkdir', 'link', 'unlink']) {
      for (let n = 1; n < 80; n++) {
        const lib = await make();
        const before = snapshot(lib);
        failAt(op, n);
        const failing = disk.before!;
        let hit = false;
        disk.before = (now, ...paths) => {
          try {
            failing(now, ...paths);
          } catch (error) {
            hit = true;
            throw error;
          }
        };
        const result = await importIt(lib.store, lib);
        disk.before = null;
        if (result.status === 'blocked') {
          broken++;
          expect(snapshot(lib), `${op} ${n} failing`).toEqual(before);
          expect(await importIt(lib.store, lib)).toMatchObject({ status: 'imported' });
        }
        expect(lib.files()).toHaveLength(3);

        const other = await make();
        const was = snapshot(other);
        const reached = await killedAt(other.another(), op, n, (store) => importIt(store, other));
        await other.another().changes.exclusive(async () => undefined);
        const now = snapshot(other);
        // Not recorded yet means that nothing happened.
        if (reached && JSON.stringify(now.files.map((f) => f.size)) === JSON.stringify(was.files.map((f) => f.size))) {
          killed++;
          expect(now.disk, `${op} ${n} killed`).toEqual(was.disk);
        }
        expect(await importIt(other.another(), other), `${op} ${n} killed`).toMatchObject({ status: 'imported' });
        done(other, `${op} ${n} killed`);
        if (!hit && !reached) break;
      }
    }
    expect(broken).toBeGreaterThanOrEqual(15);
    expect(killed).toBeGreaterThanOrEqual(15);
  }, 120_000);
});
