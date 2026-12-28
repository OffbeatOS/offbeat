import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays, users } from '../src/db/schema.js';
import type { FileStore } from '../src/music/files.js';
import { type TestTags, flac, put } from './audio-files.js';
import { disk, failAt, killedAt } from './broken-disk.js';
import { DRUBLIC } from './fake-metadata.js';
import { library, tree } from './music-helpers.js';

export const TITLES = ['Linoleum', 'Leave It Alone', 'Dig'];
export const tagsFor = (i: number, more: TestTags = {}): TestTags => ({ title: TITLES[i], artist: 'NOFX', album: 'Punk in Drublic', track: i + 1, ...more });
export type Library = Awaited<ReturnType<typeof library>>;

/** Punk in Drublic under names of its own, scanned, with a cover beside it and a play of its first track. */
export async function withAlbum(folder = 'NOFX/Drublic', options: Parameters<typeof library>[0] = {}) {
  const lib = await library(options);
  TITLES.forEach((_, i) => put(path.join(lib.music, folder, `${i + 1}.flac`), flac(tagsFor(i), { fill: i })));
  put(path.join(lib.music, folder, 'cover.jpg'), 'cover');
  await lib.store.scan();
  expect(Object.values(lib.linked())).toEqual([1, 2, 3].map((n) => `${folder}/${n}.flac`));
  const user = lib.db.insert(users).values({ username: 'sam', passwordHash: 'x' }).returning().get();
  const played = lib.files()[0]!.id;
  lib.db.insert(plays).values({ userId: user.id, trackFileId: played, title: 'Linoleum', artistName: 'NOFX', albumTitle: DRUBLIC.title, mimeType: 'audio/flac', playedAt: new Date() }).run();
  return { ...lib, played };
}

/** Everything that must be as it was after a change failed: files with their bytes, and rows. */
export const snapshot = (lib: Pick<Library, 'base' | 'db'>) => ({
  disk: tree(lib.base).map((name) => [name, readFileSync(path.join(lib.base, name)).toString('base64')]),
  files: lib.db.select().from(musicFiles).orderBy(musicFiles.id).all(),
  tracks: lib.db.select().from(musicTracks).orderBy(musicTracks.id).all(),
  albums: lib.db.select().from(musicAlbums).all(),
  artists: lib.db.select().from(musicArtists).all(),
  plays: lib.db.select().from(plays).all(),
});

/** Files as they were, whatever time an interrupted copy gave them. */
const settled = (s: ReturnType<typeof snapshot>) => ({ ...s, files: s.files.map((f) => ({ ...f, modifiedAt: 0 })) });

/**
 * Fails, and then kills, the change at every single disk operation it does.
 * Each time the library must be exactly as it was before, or (when what broke
 * was only tidying up) exactly as it is after the change. `make` builds the same library each time.
 */
export async function survives<L extends Library>(make: () => Promise<L>, change: (store: FileStore, lib: L) => Promise<unknown>, ops = ['mkdir', 'copyFile', 'link', 'unlink', 'rename']) {
  let broken = 0;
  let killed = 0;
  for (const op of ops) {
    for (let n = 1; n < 60; n++) {
      const lib = await make();
      const before = snapshot(lib);
      failAt(op, n);
      const failed = await change(lib.store, lib).then(
        () => false,
        () => true,
      );
      disk.before = null;
      const after = snapshot(lib);
      if (failed) {
        broken++;
        expect(after, `${op} ${n} failing`).toEqual(before);
        // And once the trouble is over, it simply works.
        await change(lib.store, lib);
      } else {
        expect(after.files.every((f) => after.disk.some(([name]) => path.join(lib.base, name!) === f.path))).toBe(true);
      }

      const other = await make();
      const was = snapshot(other);
      const reached = await killedAt(other.another(), op, n, (store) => change(store, other));
      await other.another().changes.exclusive(async () => undefined);
      const now = snapshot(other);
      if (reached && settled(now).files.length === was.files.length && JSON.stringify(now.files.map((f) => f.path)) === JSON.stringify(was.files.map((f) => f.path))) {
        killed++;
        expect(settled(now), `${op} ${n} killed`).toEqual(settled(was));
      }
      // Whatever happened, every byte that was there is still there.
      const bytes = (s: typeof was) => s.disk.map(([, body]) => body!);
      expect(bytes(now), `${op} ${n} killed`).toEqual(expect.arrayContaining(bytes(was)));
      await other.another().scan();
      expect(other.db.select().from(musicFiles).all().filter((f) => f.path.includes('.part'))).toEqual([]);
      if (!failed && !reached) break;
    }
  }
  return { broken, killed };
}
