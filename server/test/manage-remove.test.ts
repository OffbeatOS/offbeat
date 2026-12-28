import { rmSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, plays } from '../src/db/schema.js';
import type { Target } from '../src/music/removing.js';
import { flac, put } from './audio-files.js';
import { disk, fail } from './broken-disk.js';
import { DRUBLIC, NOFX } from './fake-metadata.js';
import { type Library, snapshot, survives, tagsFor, withAlbum } from './manage-helpers.js';
import { tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const artist = (lib: Library): Target => ({ artist: lib.db.select().from(musicArtists).get()!, album: null });
const album = (lib: Library): Target => ({ artist: lib.db.select().from(musicArtists).get()!, album: lib.db.select().from(musicAlbums).get()! });
const names = (lib: Library) => tree(lib.music).map((f) => f.replace(/^\.offbeat-recycle\/[^/]+\//, 'recycled: '));

describe('removing with files', () => {
  it('moves an album and what lies beside it to the recycle folder, and stops wanting it', async () => {
    const lib = await withAlbum();
    lib.db.update(musicAlbums).set({ monitored: true }).run();
    expect(await lib.store.remover.remove(album(lib), { withFiles: true })).toEqual({ files: 3 });
    expect(names(lib)).toEqual(['1.flac', '2.flac', '3.flac', 'cover.jpg'].map((n) => `recycled: NOFX/Drublic/${n}`));
    expect(existsSync(path.join(lib.music, 'NOFX'))).toBe(false);
    expect(lib.files()).toEqual([]);
    // The row stays, unmonitored: without it the next refresh would add the album again, wanted.
    expect(lib.db.select().from(musicAlbums).get()).toMatchObject({ mbid: DRUBLIC.mbid, monitored: false });
    expect(lib.db.select().from(plays).get()).toMatchObject({ trackFileId: 0, title: 'Linoleum' });
    await lib.store.scan();
    expect(lib.files()).toEqual([]);
  });

  it('removes an artist, and leaves alone what is not theirs', async () => {
    const lib = await withAlbum();
    put(path.join(lib.music, 'NOFX', 'Drublic', 'other.flac'), flac({ title: 'Someone else', artist: 'Else', album: 'Other' }));
    await lib.store.scan();
    await lib.store.remover.remove(artist(lib), { withFiles: true });
    expect(lib.db.select().from(musicArtists).all()).toEqual([]);
    expect(lib.db.select().from(musicAlbums).all()).toEqual([]);
    // Other music is still there, and the cover may be about that.
    expect(names(lib)).toEqual(['recycled: NOFX/Drublic/1.flac', 'recycled: NOFX/Drublic/2.flac', 'recycled: NOFX/Drublic/3.flac', 'NOFX/Drublic/cover.jpg', 'NOFX/Drublic/other.flac'].sort((a, b) => Number(a.startsWith('NOFX')) - Number(b.startsWith('NOFX'))));
  });

  it('keeps two files of one name apart in the recycle folder', async () => {
    const lib = await withAlbum();
    const first = lib.files()[0]!;
    await lib.store.recycle([first.id]);
    put(first.path, flac(tagsFor(0), { fill: 50 }));
    await lib.store.scan();
    await lib.store.recycle([lib.files().find((f) => f.path === first.path)!.id]);
    expect(names(lib).filter((n) => n.startsWith('recycled'))).toEqual(['recycled: NOFX/Drublic/1 (2).flac', 'recycled: NOFX/Drublic/1.flac']);
  });

  it('changes nothing while the disk is away', async () => {
    const lib = await withAlbum();
    rmSync(lib.music, { recursive: true });
    mkdirSync(lib.music);
    const before = snapshot(lib);
    await expect(lib.store.remover.remove(artist(lib), { withFiles: true })).rejects.toThrow('Check that its disk is mounted');
    expect(snapshot(lib)).toEqual(before);
  });

  it('is all or nothing, whatever step fails or is the last one before a kill', async () => {
    const { broken, killed } = await survives(withAlbum, (store, lib) => store.remover.remove(artist(lib), { withFiles: true }));
    // Four files: a new name and letting go of the old one for each.
    expect(broken).toBeGreaterThanOrEqual(8);
    expect(killed).toBeGreaterThanOrEqual(8);
  }, 60_000);

  it('is all or nothing on another disk too', async () => {
    const make = async () => {
      const lib = await withAlbum();
      const bin = path.join(lib.base, 'bin');
      mkdirSync(bin);
      const { loadLibraryOptions, saveLibraryOptions } = await import('../src/music/options.js');
      saveLibraryOptions(lib.settings, { ...loadLibraryOptions(lib.settings), recycleFolder: bin });
      return lib;
    };
    const lib = await make();
    const across = (from?: string, to?: string) => from!.startsWith(lib.music) !== to!.startsWith(lib.music);
    disk.before = (op, from, to) => {
      if ((op === 'link' || op === 'rename') && across(from, to)) fail('EXDEV');
      if (op === 'unlink' && from === path.join(lib.music, 'NOFX', 'Drublic', 'cover.jpg')) fail('EIO');
    };
    const before = snapshot(lib);
    await expect(lib.store.remover.remove(artist(lib), { withFiles: true })).rejects.toThrow('The disk reported an error');
    expect(snapshot(lib)).toEqual(before);
    disk.before = (op, from, to) => {
      if ((op === 'link' || op === 'rename') && across(from, to)) fail('EXDEV');
    };
    await lib.store.remover.remove(artist(lib), { withFiles: true });
    expect(tree(lib.music)).toEqual([]);
    expect(tree(path.join(lib.base, 'bin')).map((f) => f.split('/').slice(2).join('/'))).toEqual(['NOFX/Drublic/1.flac', 'NOFX/Drublic/2.flac', 'NOFX/Drublic/3.flac', 'NOFX/Drublic/cover.jpg']);
  });

  it('waits to put things back until the disk is there again, and changes nothing else before that', async () => {
    const lib = await withAlbum();
    const before = snapshot(lib);
    disk.before = (op) => op === 'link' && links++ > 0 && fail('EIO');
    let links = 0;
    // The way back fails as well.
    await expect(lib.store.remover.remove(artist(lib), { withFiles: true })).rejects.toThrow();
    expect(lib.log.error).toHaveBeenCalled();
    disk.before = (op) => (op === 'link' || op === 'rename') && fail('EIO');
    await expect(lib.store.recycle([1])).rejects.toThrow('was cut short');
    await lib.store.scan();
    expect(lib.store.scanStatus()).toMatchObject({ state: 'failed', error: expect.stringContaining('was cut short') });
    expect(lib.files()).toHaveLength(3);
    disk.before = null;
    await lib.store.scan();
    expect(snapshot(lib)).toEqual(before);
  });
});

describe('removing without files', () => {
  it('leaves the files, and a scan does not bring the artist back', async () => {
    const lib = await withAlbum();
    const disk = tree(lib.music);
    await lib.store.remover.remove(artist(lib), { withFiles: false });
    expect(lib.db.select().from(musicArtists).all()).toEqual([]);
    for (let i = 0; i < 2; i++) {
      await lib.store.scan();
      expect(tree(lib.music)).toEqual(disk);
      expect(lib.db.select().from(musicArtists).all()).toEqual([]);
      expect(lib.store.scanStatus()).toMatchObject({ matched: 0, unmatched: 3 });
    }
    expect(lib.db.select().from(plays).get()!.trackFileId).toBe(lib.played);
    // Until someone adds them again.
    await lib.metadata.ensureArtist(NOFX.mbid);
    await lib.store.scan();
    expect(lib.store.scanStatus()).toMatchObject({ matched: 3, unmatched: 0 });
  });

  it('does the same for one album, until it is wanted again', async () => {
    const lib = await withAlbum();
    await lib.store.remover.remove(album(lib), { withFiles: false });
    expect(Object.values(lib.linked())).toEqual([null, null, null]);
    await lib.store.scan();
    expect(lib.db.select().from(musicFiles).all().every((f) => f.albumId === null)).toBe(true);
    lib.db.update(musicAlbums).set({ monitored: true }).run();
    await lib.store.scan();
    expect(lib.store.scanStatus()).toMatchObject({ matched: 3 });
  });
});
