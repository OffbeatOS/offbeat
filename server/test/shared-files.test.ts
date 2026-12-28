import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { musicArtists } from '../src/db/schema.js';
import type { Progress } from '../src/music/file-job.js';
import type { FileStore } from '../src/music/files.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import { flac, put } from './audio-files.js';
import { breaksAnywhere } from './break-anywhere.js';
import { disk, fail } from './broken-disk.js';
import { DRUBLIC } from './fake-metadata.js';
import { type Library, tagsFor, withAlbum } from './manage-helpers.js';
import { library, tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

/** Everything that tells whether shared files were touched: names, bytes, times, rights, and which file each is. */
const look = (folder: string) =>
  tree(folder).map((name) => {
    const { mtimeMs, ino, mode } = statSync(path.join(folder, name));
    return [name, readFileSync(path.join(folder, name)).toString('base64'), mtimeMs, ino, mode];
  });
// As bigint: a file's number on Windows is larger than a plain number holds exactly, so two files could look like one.
const sameFile = (a: string, b: string) => statSync(a, { bigint: true }).ino === statSync(b, { bigint: true }).ino;
const quiet: Progress = { total: () => undefined, done: () => undefined, leave: () => undefined, stopping: () => false };
const artist = (lib: Library) => lib.db.select().from(musicArtists).get()!;
const all = (lib: Library) => ({ artist: artist(lib), album: null });
const writeTags = async (store: FileStore, lib: Library) => {
  const choices = { cover: false, clear: false };
  const { token } = await store.tagger.preview(all(lib), choices);
  await store.tagger.write(all(lib), token, choices, quiet);
};

/** A library whose files are hard links to ones a torrent client is sharing. */
async function withShared() {
  const lib = await withAlbum();
  const torrent = path.join(lib.downloads, 'NOFX - Punk in Drublic');
  mkdirSync(torrent);
  for (const n of [1, 2, 3]) linkSync(path.join(lib.music, 'NOFX', 'Drublic', `${n}.flac`), path.join(torrent, `${n}.flac`));
  const other = path.join(lib.base, 'other');
  mkdirSync(other);
  return { ...lib, torrent, to: await lib.store.folders.add(other), before: look(torrent) };
}

describe('files a torrent client is still sharing stay exactly as they are', () => {
  it('when tags are written to the library', async () => {
    const lib = await withShared();
    await writeTags(lib.store, lib);
    expect(look(lib.torrent)).toEqual(lib.before);
    for (const file of lib.files()) {
      expect(readFileSync(file.path).includes('ALBUMARTIST=NOFX')).toBe(true);
      expect(sameFile(file.path, path.join(lib.torrent, path.basename(file.path)))).toBe(false);
    }
    // Emptying the recycle folder takes away a name, not the file.
    rmSync(path.join(lib.music, '.offbeat-recycle'), { recursive: true });
    expect(look(lib.torrent)).toEqual(lib.before);
  });

  it('wherever writing tags fails or is killed', async () => {
    const check = (lib: Awaited<ReturnType<typeof withShared>>, when = 'done') => expect(look(lib.torrent), when).toEqual(lib.before);
    const { broken, killed } = await breaksAnywhere(withShared, writeTags, { ops: ['open', 'write', 'sync', 'link', 'unlink'], check, finished: check });
    expect(broken).toBeGreaterThanOrEqual(15);
    expect(killed).toBeGreaterThanOrEqual(15);
  }, 120_000);

  it.each([false, true])('when the artist moves to another music folder (on another disk: %s)', async (far) => {
    const lib = await withShared();
    if (far) disk.before = (op, from, to) => (op === 'link' || op === 'rename') && from!.startsWith(lib.music) !== to!.startsWith(lib.music) && fail('EXDEV');
    const { token } = await lib.store.mover.preview(artist(lib), lib.to.id);
    await lib.store.mover.move(artist(lib), lib.to.id, token, quiet);
    expect(lib.files().every((file) => file.path.startsWith(lib.to.path) && existsSync(file.path))).toBe(true);
    expect(look(lib.torrent)).toEqual(lib.before);
    // On the same disk it is still one file with two names.
    expect(sameFile(lib.files()[0]!.path, path.join(lib.torrent, '1.flac'))).toBe(!far);
  });

  it('when tags are written on import, also to a file that could not get any and is a hard link', async () => {
    const lib = await library();
    saveLibraryOptions(lib.settings, { ...loadLibraryOptions(lib.settings), writeTags: true });
    const torrent = path.join(lib.downloads, 'NOFX - Punk in Drublic');
    const odd = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), flac(tagsFor(2))]);
    [0, 1, 2].forEach((i) => put(path.join(torrent, `${i + 1}.flac`), i === 2 ? odd : flac(tagsFor(i), { fill: 40 + i })));
    const before = look(torrent);
    const importIt = () => lib.store.importDownload({ path: torrent, title: path.basename(torrent), albumMbid: DRUBLIC.mbid, quality: 'lossless', force: true, shared: true });
    expect(await importIt()).toMatchObject({ status: 'imported', files: 3 });
    expect(look(torrent)).toEqual(before);
    const files = lib.files();
    expect(files.map((file) => readFileSync(file.path).includes('ALBUMARTIST=NOFX'))).toEqual([true, true, false]);
    expect(files.map((file, i) => sameFile(file.path, path.join(torrent, `${i + 1}.flac`)))).toEqual([false, false, true]);
    // Asked again, as after a restart: done already, and nothing is touched.
    expect(await importIt()).toMatchObject({ status: 'imported', files: 3 });
    expect(lib.files()).toEqual(files);
    expect(look(torrent)).toEqual(before);
  });
});
