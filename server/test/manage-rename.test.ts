import { eq } from 'drizzle-orm';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays } from '../src/db/schema.js';
import type { FileStore } from '../src/music/files.js';
import { loadLibraryOptions, saveLibraryOptions } from '../src/music/options.js';
import type { Target } from '../src/music/removing.js';
import { flac, put } from './audio-files.js';
import { WALL } from './fake-metadata.js';
import { type Library, snapshot, survives, tagsFor, withAlbum } from './manage-helpers.js';
import { library, tree } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const album = (lib: Library): Target => ({ artist: lib.db.select().from(musicArtists).get()!, album: lib.db.select().from(musicAlbums).get()! });
const artist = (lib: Library): Target => ({ ...album(lib), album: null });
const rename = async (store: FileStore, target: Target) => store.renamer.rename(target, (await store.renamer.preview(target)).token);
const naming = (lib: Library, template: string) => saveLibraryOptions(lib.settings, { ...loadLibraryOptions(lib.settings), naming: template });
const NEW = ['01 - Linoleum', '02 - Leave It Alone', '03 - Dig'].map((n) => `NOFX/Punk in Drublic (1994)/${n}.flac`);

/** An album named by the template, with the names of its first two files swapped. */
async function swapped() {
  const lib = await withAlbum('NOFX/Punk in Drublic (1994)');
  await rename(lib.store, album(lib));
  const [a, b] = NEW.map((n) => path.join(lib.music, n)) as [string, string];
  renameSync(a, `${a}.x`);
  renameSync(b, a);
  renameSync(`${a}.x`, b);
  const files = lib.files();
  const [one, two] = [files.find((f) => f.path === a)!, files.find((f) => f.path === b)!];
  lib.db.update(musicFiles).set({ path: 'x' }).where(eq(musicFiles.id, one.id)).run();
  lib.db.update(musicFiles).set({ path: a }).where(eq(musicFiles.id, two.id)).run();
  lib.db.update(musicFiles).set({ path: b }).where(eq(musicFiles.id, one.id)).run();
  expect(lib.linked()).toMatchObject({ Linoleum: NEW[1], 'Leave It Alone': NEW[0] });
  return lib;
}

describe('renaming', () => {
  it('shows the new names first, touching nothing, then uses them and keeps ids and plays', async () => {
    const lib = await withAlbum();
    const before = snapshot(lib);
    const plan = await lib.store.renamer.preview(album(lib));
    expect(plan).toMatchObject({ unchanged: 0, beside: 1 });
    expect(plan.files.map((f) => [f.from, f.to, f.problem])).toEqual(NEW.map((to, i) => [`NOFX/Drublic/${i + 1}.flac`, to, null]));
    expect(snapshot(lib)).toEqual(before);

    expect(await lib.store.renamer.rename(album(lib), plan.token)).toEqual({ renamed: 3 });
    expect(tree(lib.music)).toEqual([...NEW, 'NOFX/Punk in Drublic (1994)/cover.jpg']);
    expect(existsSync(path.join(lib.music, 'NOFX', 'Drublic'))).toBe(false);
    expect(Object.values(lib.linked())).toEqual(NEW);
    expect(lib.files().map((f) => f.id).sort()).toEqual(before.files.map((f) => f.id).sort());
    expect(lib.db.select().from(plays).get()!.trackFileId).toBe(lib.played);
    expect(lib.linked().Linoleum).toBe(NEW[0]);
    // The next scan has nothing to do, and neither does renaming again.
    const files = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(files);
    expect(await lib.store.renamer.preview(album(lib))).toMatchObject({ files: [], unchanged: 3, beside: 0 });
  });

  it('does nothing when files changed since the preview', async () => {
    const lib = await withAlbum();
    const { token } = await lib.store.renamer.preview(album(lib));
    naming(lib, '{artist}/{album}/{track} {title}');
    const before = snapshot(lib);
    await expect(lib.store.renamer.rename(album(lib), token)).rejects.toThrow('changed since this preview');
    expect(snapshot(lib)).toEqual(before);
  });

  it('never takes a name another file has, and says so', async () => {
    const lib = await withAlbum();
    const stray = put(path.join(lib.music, NEW[1]!), 'someone put this here');
    const plan = await lib.store.renamer.preview(album(lib));
    expect(plan.files.map((f) => f.problem)).toEqual([null, 'Another file already has this name.', null]);
    expect(await lib.store.renamer.rename(album(lib), plan.token)).toEqual({ renamed: 2 });
    expect(readFileSync(stray, 'utf8')).toBe('someone put this here');
    expect(Object.values(lib.linked())).toEqual([NEW[0], 'NOFX/Drublic/2.flac', NEW[2]]);
    // Its cover stays with what is still in the old folder.
    expect(tree(lib.music)).toContain('NOFX/Drublic/cover.jpg');
  });

  it('gives no two files one name, and a file kept back keeps back the one that waits for its name', async () => {
    const lib = await withAlbum();
    naming(lib, '{artist}/{album}/{title}');
    lib.db.update(musicTracks).set({ title: 'Same' }).run();
    const plan = await lib.store.renamer.preview(album(lib));
    expect(plan.files.map((f) => f.problem)).toEqual(Array(3).fill('Another file would get the same name.'));
    expect(await lib.store.renamer.rename(album(lib), plan.token)).toEqual({ renamed: 0 });

    const other = await swapped();
    lib.db.update(musicTracks).set({ title: 'x' }).run();
    rmTrack(other);
    // The file at the first name belongs nowhere now but keeps that name, so the other cannot have it.
    expect((await other.store.renamer.preview(album(other))).files.filter((f) => f.to === NEW[0]).map((f) => f.problem)).toEqual([expect.stringContaining('name')]);
  });
  const rmTrack = (lib: Library) => {
    const file = lib.files().find((f) => f.path.endsWith('01 - Linoleum.flac'))!;
    lib.db.update(musicFiles).set({ albumId: null }).where(eq(musicFiles.id, file.id)).run();
  };

  it('swaps two names', async () => {
    const lib = await swapped();
    const byId = new Map(lib.files().map((f) => [f.id, readFileSync(f.path)]));
    expect(await rename(lib.store, album(lib))).toEqual({ renamed: 2 });
    expect(Object.values(lib.linked())).toEqual(NEW);
    for (const file of lib.files()) expect(readFileSync(file.path).equals(byId.get(file.id)!)).toBe(true);
  });

  it('changes only upper and lower case', async () => {
    const lib = await withAlbum('nofx/PUNK in Drublic (1994)');
    const { files } = await lib.store.renamer.preview(artist(lib));
    expect(files).toHaveLength(3);
    await rename(lib.store, artist(lib));
    const now = tree(lib.music).filter((f) => f.endsWith('.flac'));
    expect(now.map((f) => path.posix.basename(f))).toEqual(NEW.map((f) => path.posix.basename(f)));
    // As the disk writes it, so a scan sees the same files.
    expect(Object.values(lib.linked())).toEqual(now);
    const rows = lib.files();
    await lib.store.scan();
    expect(lib.files()).toEqual(rows);
    // Again, with nothing but the case of the file names wrong.
    for (const row of rows) lib.db.update(musicTracks).set({ title: 'LOUD' }).where(eq(musicTracks.fileId, row.id)).run();
    await rename(lib.store, artist(lib));
    lib.db.update(musicTracks).set({ title: 'loud' }).run();
    expect(await rename(lib.store, artist(lib))).toEqual({ renamed: 3 });
    expect(tree(lib.music).filter((f) => f.endsWith('.flac')).map((f) => path.posix.basename(f))).toEqual(['01 - loud.flac', '02 - loud.flac', '03 - loud.flac']);
  });

  it('keeps one album in the folder its artist has, and gives a whole artist the one from the template', async () => {
    const lib = await withAlbum('Fat Mike/Drublic');
    expect((await lib.store.renamer.preview(album(lib))).files[0]!.to).toBe('Fat Mike/Punk in Drublic (1994)/01 - Linoleum.flac');
    await rename(lib.store, artist(lib));
    expect(Object.values(lib.linked())).toEqual(NEW);
    expect(lib.db.select().from(musicArtists).get()!.path).toBe(path.join(lib.music, 'NOFX'));
    expect(existsSync(path.join(lib.music, 'Fat Mike'))).toBe(false);
  });

  it('brings covers of disc folders along', async () => {
    const lib = await library();
    WALL.releases[0]!.tracks.forEach((t, i) => put(path.join(lib.music, 'pf', 'wall', `CD${t.disc}`, `${(i % 2) + 1}.flac`), flac({ title: t.title, artist: 'Pink Floyd', album: 'The Wall', disc: t.disc, track: (i % 2) + 1 }, { fill: i })));
    put(path.join(lib.music, 'pf', 'wall', 'cover.jpg'), 'front');
    put(path.join(lib.music, 'pf', 'wall', 'CD1', 'disc.jpg'), 'disc');
    await lib.store.scan();
    expect(await rename(lib.store, album(lib))).toEqual({ renamed: 4 });
    expect(tree(lib.music)).toEqual(['101 - In the Flesh.flac', '102 - The Thin Ice.flac', '201 - Hey You.flac', '202 - Is There Anybody Out There.flac', 'CD1/disc.jpg', 'cover.jpg'].map((n) => `pf/The Wall (1979)/${n}`));
  });

  it('leaves files alone that it does not know', async () => {
    const lib = await withAlbum();
    const plan = await lib.store.renamer.preview(album(lib));
    writeFileSync(path.join(lib.music, NEW[0]!.replace('Punk in Drublic (1994)/', '')), 'x');
    expect(await lib.store.renamer.rename(album(lib), plan.token)).toEqual({ renamed: 3 });
    expect(tree(lib.music)).toContain('NOFX/01 - Linoleum.flac');
  });

  it('is all or nothing, whatever step fails or is the last one before a kill', async () => {
    const { broken, killed } = await survives(withAlbum, (store, lib) => rename(store, artist(lib)));
    expect(broken).toBeGreaterThanOrEqual(8);
    expect(killed).toBeGreaterThanOrEqual(8);
  }, 60_000);

  it('is all or nothing for names that are swapped, where a wrong guess would swap the music', async () => {
    const { broken, killed } = await survives(swapped, (store, lib) => rename(store, album(lib)));
    expect(broken).toBeGreaterThanOrEqual(8);
    expect(killed).toBeGreaterThanOrEqual(7);
  }, 60_000);
});

it('names extra files by what they say themselves', async () => {
  const lib = await withAlbum();
  put(path.join(lib.music, 'NOFX/Drublic/9.flac'), flac(tagsFor(0, { title: 'Bonus', track: 9 }), { fill: 9 }));
  await lib.store.scan();
  lib.db.update(musicFiles).set({ albumId: album(lib).album!.id }).run();
  expect((await lib.store.renamer.preview(album(lib))).files.at(-1)!.to).toBe('NOFX/Punk in Drublic (1994)/09 - Bonus.flac');
});
