import type { ImportAlbum, ImportChoice, ImportLook, ImportSource } from '@offbeat/shared';
import type { FastifyBaseLogger } from 'fastify';
import { eq } from 'drizzle-orm';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { musicArtists, musicFiles, musicTracks, plays } from '../src/db/schema.js';
import type { FileStore } from '../src/music/files.js';
import { type BlockedDownloads, ManualImport } from '../src/music/manual-import.js';
import { Places } from '../src/music/places.js';
import { flac, put } from './audio-files.js';
import { DRUBLIC, NOFX, WALL } from './fake-metadata.js';
import { type Library, snapshot, survives, tagsFor, withAlbum } from './manage-helpers.js';
import { library, tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const row = (lib: Library, folder: string) => ({ id: 7, status: 'blocked', path: folder, albumMbid: DRUBLIC.mbid, quality: 'lossless', releaseTitle: 'NOFX-Punk', error: 'No' }) as unknown as ReturnType<BlockedDownloads['get']>;
const manual = (lib: Library, store: FileStore = lib.store, folder = lib.downloads) =>
  new ManualImport(lib.db, lib.metadata, store.importer, new Places(store.folders, () => [lib.downloads]), { get: () => row(lib, folder), pathMap: () => null }, lib.log as unknown as FastifyBaseLogger);

/** What a person would send after agreeing with everything Offbeat thinks. */
const agree = (look: ImportLook, album: ImportAlbum): ImportChoice[] =>
  album.matches.map(({ path: at, medium, position }) => {
    const { size, modifiedAt } = look.groups.flatMap((g) => g.files).find((f) => f.path === at)!;
    return { path: at, size, modifiedAt, albumMbid: album.mbid, releaseMbid: album.releaseMbid, track: { medium, position } };
  });

async function importAll(lib: Library, source: ImportSource, store?: FileStore, folder?: string) {
  const by = manual(lib, store, folder);
  const look = await by.look(source);
  const album = await by.match(DRUBLIC.mbid, look.groups.flatMap((g) => g.files.map((f) => f.path)), source);
  return by.import(source, agree(look, album));
}

/** Two tracks of the album in the downloads folder, over an album that is in the library. */
async function withDownload() {
  const lib = await withAlbum();
  const folder = path.join(lib.downloads, 'NOFX-Punk');
  [0, 1].forEach((i) => put(path.join(folder, `${i}.flac`), flac(tagsFor(i), { fill: 40 + i })));
  put(path.join(folder, 'other.flac'), flac({ title: 'Other', artist: 'Else', album: 'Else' }, { fill: 60 }));
  return { ...lib, folder };
}

describe('sorting files by hand', () => {
  it('shows what files seem to be without adding anything, then imports the chosen ones', async () => {
    const lib = await library();
    const folder = path.join(lib.downloads, 'mix');
    [0, 1, 2].forEach((i) => put(path.join(folder, `${i}.flac`), flac(tagsFor(i), { fill: i })));
    put(path.join(folder, 'bad.flac'), 'not audio');
    const by = manual(lib);
    const look = await by.look({ path: folder });
    expect(look).toMatchObject({ moves: true, unreadable: [path.join(folder, 'bad.flac')], groups: [{ artist: 'NOFX', album: 'Punk in Drublic', albumMbid: DRUBLIC.mbid }] });
    const paths = look.groups[0]!.files.map((f) => f.path);
    const album = await by.match(DRUBLIC.mbid, paths, { path: folder });
    expect(album).toMatchObject({ title: 'Punk in Drublic', artist: 'NOFX', year: 1994 });
    expect(album.matches.map((m) => m.position)).toEqual([1, 2, 3]);
    expect(lib.db.select().from(musicArtists).all()).toEqual([]);

    // A person knows better: the first file is the third track, and the last one stays out.
    const choices = agree(look, album).slice(0, 2);
    choices[0]!.track = { medium: 1, position: 3 };
    expect(await by.import({ path: folder }, choices)).toEqual({ files: 2, upgraded: false });
    expect(lib.linked()).toEqual({ Linoleum: null, 'Leave It Alone': 'NOFX/Punk in Drublic (1994)/02 - Leave It Alone.flac', Dig: 'NOFX/Punk in Drublic (1994)/03 - Dig.flac' });
    expect(tree(folder)).toEqual(['2.flac', 'bad.flac']);
  });

  it('puts files that are in a music folder on an album where they are, and recycles what they replace', async () => {
    const lib = await withAlbum();
    const stray = put(path.join(lib.music, 'stray', 'x.flac'), flac({ title: 'Mystery' }, { fill: 70 }));
    await lib.store.scan();
    const by = manual(lib);
    expect((await by.folders(null)).unmatched).toEqual([{ path: path.dirname(stray), files: 1 }]);
    const look = await by.look({ path: path.dirname(stray) });
    expect(look).toMatchObject({ moves: false, groups: [{ albumMbid: null }] });
    const { size, modifiedAt } = look.groups[0]!.files[0]!;
    const album = await by.match(DRUBLIC.mbid, [stray], { path: path.dirname(stray) });
    expect(await by.import({ path: path.dirname(stray) }, [{ path: stray, size, modifiedAt, albumMbid: DRUBLIC.mbid, releaseMbid: album.releaseMbid, track: { medium: 1, position: 1 } }])).toEqual({ files: 1, upgraded: true });
    expect(lib.linked().Linoleum).toBe('stray/x.flac');
    expect(tree(lib.music).filter((f) => f.startsWith('.offbeat-recycle')).map((f) => f.split('/').slice(2).join('/'))).toEqual(['NOFX/Drublic/1.flac']);
    // Plays go on counting for the track.
    expect(lib.db.select().from(plays).get()!.trackFileId).toBe(lib.files().find((f) => f.path === stray)!.id);
    const files = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(files);
  });

  it('trades the tracks of two files without recycling either', async () => {
    const lib = await withAlbum();
    const source = { path: path.join(lib.music, 'NOFX') };
    const by = manual(lib);
    const look = await by.look(source);
    expect(look.groups[0]!.files.map((f) => f.albumTrack)).toEqual(['1-1', '1-2', '1-3']);
    const album = await by.match(DRUBLIC.mbid, look.groups[0]!.files.map((f) => f.path), source);
    const [one, two] = agree(look, album) as [ImportChoice, ImportChoice];
    [one.track, two.track] = [two.track, one.track];
    await by.import(source, [one, two]);
    expect(Object.values(lib.linked())).toEqual(['NOFX/Drublic/2.flac', 'NOFX/Drublic/1.flac', 'NOFX/Drublic/3.flac']);
    expect(lib.files()).toHaveLength(3);
  });

  it('refuses two files on one track, a changed file, and a changed track list', async () => {
    const lib = await withDownload();
    const by = manual(lib);
    const source = { path: lib.folder };
    const look = await by.look(source);
    const choices = agree(look, await by.match(DRUBLIC.mbid, look.groups.flatMap((g) => g.files.map((f) => f.path)), source));
    const before = snapshot(lib);
    await expect(by.import(source, choices.map((c) => ({ ...c, track: choices[0]!.track })))).rejects.toThrow('Two files are on the same track');
    await expect(by.import(source, choices.map((c) => ({ ...c, size: c.size + 1 })))).rejects.toThrow('has changed or is gone');
    await expect(by.import(source, choices.map((c) => ({ ...c, releaseMbid: WALL.releases[0]!.mbid })))).rejects.toThrow('track list of Punk in Drublic has changed');
    expect(snapshot(lib)).toEqual(before);
  });

  it('never looks outside the music and downloads folders', async () => {
    const lib = await withDownload();
    const secret = path.join(lib.base, 'secret');
    put(path.join(secret, 'x.flac'), flac(tagsFor(0)));
    symlinkSync(secret, path.join(lib.downloads, 'link'), 'junction');
    symlinkSync(secret, path.join(lib.folder, 'link'), 'junction');
    mkdirSync(path.join(lib.downloads, '_UNPACK_busy'));
    mkdirSync(path.join(lib.music, '.offbeat-recycle'));
    const by = manual(lib);
    expect(await by.folders(lib.downloads)).toMatchObject({ parent: null, folders: ['NOFX-Punk'], files: 0 });
    expect(await by.folders(lib.folder)).toMatchObject({ parent: lib.downloads, folders: [], files: 3 });
    const bad = [lib.base, secret, `${lib.downloads}/../secret`, 'secret', path.join(lib.downloads, 'link'), path.join(lib.downloads, '_UNPACK_busy'), path.join(lib.music, '.offbeat-recycle')];
    for (const at of bad) {
      await expect(by.folders(at), at).rejects.toThrow('Choose something in your music folders');
      await expect(by.look({ path: at }), at).rejects.toThrow('Choose something in your music folders');
    }
    const file = { path: path.join(secret, 'x.flac'), size: 1, modifiedAt: 1, albumMbid: DRUBLIC.mbid, releaseMbid: null, track: null };
    await expect(by.import({ path: lib.folder }, [file])).rejects.toThrow('Choose something in your music folders');
    for (const at of [file.path, path.join(lib.folder, 'link', 'x.flac')]) {
      await expect(manual(lib, lib.store, lib.folder).import({ downloadId: 7 }, [{ ...file, path: at }]), at).rejects.toThrow('not part of this download');
      await expect(manual(lib, lib.store, lib.folder).match(DRUBLIC.mbid, [at], { downloadId: 7 }), at).rejects.toThrow('not part of this download');
    }
  });

  it('is all or nothing for a download, whatever step fails or is the last one before a kill', async () => {
    const { broken, killed } = await survives(withDownload, (store, lib) => importAll(lib, { downloadId: 7 }, store, lib.folder));
    expect(broken).toBeGreaterThanOrEqual(8);
    expect(killed).toBeGreaterThanOrEqual(8);
  }, 90_000);

  it('is all or nothing for files that stay where they are', async () => {
    const make = async () => {
      const lib = await withAlbum();
      const stray = put(path.join(lib.music, 'stray', 'x.flac'), flac({ title: 'Mystery' }, { fill: 70 }));
      await lib.store.scan();
      return { ...lib, stray };
    };
    const { broken, killed } = await survives(make, async (store, lib) => {
      const by = manual(lib, store);
      const source = { path: path.dirname(lib.stray) };
      const { size, modifiedAt } = (await by.look(source)).groups[0]!.files[0]!;
      return by.import(source, [{ path: lib.stray, size, modifiedAt, albumMbid: DRUBLIC.mbid, releaseMbid: DRUBLIC.releases[0]!.mbid, track: { medium: 1, position: 1 } }]);
    });
    expect(broken).toBeGreaterThanOrEqual(2);
    expect(killed).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('brings an artist back that was removed, when a person says so', async () => {
    const lib = await withAlbum();
    await lib.store.remover.remove({ artist: lib.db.select().from(musicArtists).get()!, album: null }, { withFiles: false });
    await importAll(lib, { path: path.join(lib.music, 'NOFX') });
    expect(lib.db.select().from(musicArtists).get()!.mbid).toBe(NOFX.mbid);
    expect(lib.db.select().from(musicTracks).all().every((t) => t.fileId !== null)).toBe(true);
    expect(lib.db.select().from(musicFiles).where(eq(musicFiles.id, lib.played)).get()!.albumId).not.toBeNull();
    expect(existsSync(path.join(lib.music, '.offbeat-recycle'))).toBe(false);
  });
});
