import type { FastifyBaseLogger } from 'fastify';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { saveClients } from '../src/downloads/clients.js';
import type { FileStore } from '../src/music/files.js';
import { type BlockedDownloads, ManualImport } from '../src/music/manual-import.js';
import { Places } from '../src/music/places.js';
import { flac, put } from './audio-files.js';
import { disk, fail } from './broken-disk.js';
import { DRUBLIC } from './fake-metadata.js';
import { type Library, survives, tagsFor, withAlbum } from './manage-helpers.js';
import { library, tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const importIt = (store: FileStore, folder: string, more: object = {}) =>
  store.importDownload({ path: folder, title: path.basename(folder), albumMbid: DRUBLIC.mbid, quality: 'lossless', shared: true, ...more });

/** A torrent's folder: the album, and what came along with it. */
function putTorrent(lib: Pick<Library, 'downloads'>, name = 'NOFX - Punk in Drublic') {
  const folder = path.join(lib.downloads, name);
  [0, 1, 2].forEach((i) => put(path.join(folder, `${i + 1}.flac`), flac(tagsFor(i), { fill: 40 + i })));
  put(path.join(folder, 'cover.jpg'), 'cover');
  put(path.join(folder, 'release.nfo'), 'nfo');
  return folder;
}
/** Everything that tells whether shared files were touched: names, bytes, times, and which file it is. */
const look = (folder: string) =>
  tree(folder).map((name) => {
    const { mtimeMs, ino } = statSync(path.join(folder, name));
    return [name, readFileSync(path.join(folder, name)).toString('base64'), mtimeMs, ino];
  });
// As bigint: a file's number on Windows is larger than a plain number holds exactly, so two files could look like one.
const sameFile = (a: string, b: string) => statSync(a, { bigint: true }).ino === statSync(b, { bigint: true }).ino;
const noLinksBetween = (lib: Pick<Library, 'downloads'>, code: string) => (op: string, from?: string) => {
  if (op === 'link' && from!.startsWith(lib.downloads)) fail(code);
};

describe('importing what a torrent client still shares', () => {
  it('gives the files a second name in the library, and leaves the download exactly as it was', async () => {
    const lib = await library();
    const folder = putTorrent(lib);
    const before = look(folder);
    expect(await importIt(lib.store, folder)).toEqual({ status: 'imported', files: 3, upgraded: false });
    expect(look(folder)).toEqual(before);
    const [first] = lib.files();
    expect(path.basename(first!.path)).toBe('01 - Linoleum.flac');
    expect(sameFile(first!.path, path.join(folder, '1.flac'))).toBe(true);
    // The cover is a copy: Offbeat may replace that one.
    expect(sameFile(path.join(path.dirname(first!.path), 'cover.jpg'), path.join(folder, 'cover.jpg'))).toBe(false);

    // Asked again, as after a restart, it knows the answer and still touches nothing.
    expect(await importIt(lib.another(), folder)).toEqual({ status: 'imported', files: 3, upgraded: false });
    expect(look(folder)).toEqual(before);
    expect(lib.files()).toHaveLength(3);

    // The client deletes its files one day. The library's stay.
    rmSync(folder, { recursive: true });
    expect(lib.files().every((file) => existsSync(file.path))).toBe(true);
    await lib.store.scan();
    expect(lib.files()).toHaveLength(3);
  });

  it.each(['EXDEV', 'EPERM', 'EMLINK'])('copies where links do not work (%s)', async (code) => {
    const lib = await library();
    const folder = putTorrent(lib);
    const before = look(folder);
    disk.before = noLinksBetween(lib, code);
    expect(await importIt(lib.store, folder)).toMatchObject({ status: 'imported', files: 3 });
    expect(look(folder)).toEqual(before);
    expect(sameFile(lib.files()[0]!.path, path.join(folder, '1.flac'))).toBe(false);
    expect(tree(lib.music).filter((name) => name.endsWith('.part'))).toEqual([]);
  });

  it('replaces what the library has, moving, renaming, and recycling without touching the shared files', async () => {
    const lib = await withAlbum();
    const folder = putTorrent(lib);
    const before = look(folder);
    expect(await importIt(lib.store, folder, { force: true })).toEqual({ status: 'imported', files: 3, upgraded: true });
    // The new files go to the recycle folder themselves when the next download replaces them.
    const next = putTorrent(lib, 'another');
    [0, 1, 2].forEach((i) => put(path.join(next, `${i + 1}.flac`), flac(tagsFor(i), { fill: 70 + i })));
    expect(await importIt(lib.store, next, { force: true })).toMatchObject({ status: 'imported', upgraded: true });
    expect(look(folder)).toEqual(before);
  });

  it('keeps the files of a blocked torrent that a person sorts by hand, and of any folder a torrent client uses', async () => {
    const lib = await withAlbum();
    const folder = putTorrent(lib);
    const before = look(folder);
    const row = { id: 7, status: 'blocked', protocol: 'torrent', path: folder, albumMbid: DRUBLIC.mbid, quality: 'lossless', releaseTitle: path.basename(folder) } as unknown as ReturnType<BlockedDownloads['get']>;
    const by = new ManualImport(lib.db, lib.metadata, lib.store.importer, new Places(lib.store.folders, () => [lib.downloads]), { get: () => row, pathMap: () => null }, lib.log as unknown as FastifyBaseLogger);
    const choose = async (source: { downloadId: number } | { path: string }) => {
      const files = (await by.look(source)).groups.flatMap((group) => group.files);
      const album = await by.match(DRUBLIC.mbid, files.map((file) => file.path), source);
      return by.import(source, album.matches.map(({ path: at, medium, position }) => {
        const { size, modifiedAt } = files.find((file) => file.path === at)!;
        return { path: at, size, modifiedAt, albumMbid: album.mbid, releaseMbid: album.releaseMbid, track: { medium, position } };
      }));
    };
    expect(await choose({ downloadId: 7 })).toMatchObject({ files: 3 });
    expect(look(folder)).toEqual(before);

    const other = putTorrent(lib, 'other');
    [0, 1, 2].forEach((i) => put(path.join(other, `${i + 1}.flac`), flac(tagsFor(i), { fill: 80 + i })));
    const was = look(other);
    const client = { kind: 'deluge', id: 'deluge-1', name: 'Deluge', url: 'http://deluge', category: 'music', priority: 1, enabled: false, password: 'x', torrents: { seeding: null, stalledHours: null } } as const;
    // Where its files are is not known without a path, so then any file could be one of them.
    for (const pathMap of [{ remote: '/data', local: lib.downloads }, null]) {
      saveClients(lib.settings, [{ ...client, pathMap }]);
      expect(await choose({ path: other })).toMatchObject({ files: 3 });
      expect(look(other)).toEqual(was);
    }
    saveClients(lib.settings, []);
    await choose({ path: other });
    expect(tree(other)).toEqual(['cover.jpg', 'release.nfo']);
  });
});

describe('cut short at any step', () => {
  /** `survives` compares the whole disk, the shared files included. */
  const withTorrent = async () => {
    const lib = await withAlbum();
    return { ...lib, folder: putTorrent(lib) };
  };

  it('is all or nothing with hard links', async () => {
    const { broken, killed } = await survives(withTorrent, async (store, lib) => {
      const before = look(lib.folder);
      const result = await importIt(store, lib.folder, { force: true }).finally(() => expect(look(lib.folder)).toEqual(before));
      if (result.status === 'blocked') throw new Error(result.reasons.join());
    });
    expect(broken).toBeGreaterThanOrEqual(9);
    expect(killed).toBeGreaterThanOrEqual(9);
  }, 120_000);
});
