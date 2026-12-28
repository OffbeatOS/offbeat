import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { type Mock, afterEach, vi } from 'vitest';
import { SecretBox } from '../src/crypto/secret-box.js';
import { openDatabase } from '../src/db/index.js';
import { musicFiles, musicTracks } from '../src/db/schema.js';
import { FileStore, type FileStoreOptions } from '../src/music/files.js';
import { SettingsStore } from '../src/settings/store.js';
import { DRUBLIC, FakeMetadata, WALL } from './fake-metadata.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

export function tempFolder(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'offbeat-files-')));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file below a folder, with / between folders, sorted. */
export function tree(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => !statSync(path.join(folder, name)).isDirectory())
    .map((name) => name.replaceAll('\\', '/'))
    .sort();
}

/** A library with one real, empty root folder, a downloads folder, and a fake MusicBrainz. */
export async function library(options: FileStoreOptions = {}) {
  const base = tempFolder();
  const music = path.join(base, 'music');
  const downloads = path.join(base, 'downloads');
  mkdirSync(music);
  mkdirSync(downloads);
  const db = openDatabase(':memory:');
  const settings = new SettingsStore(db, new SecretBox(randomBytes(32)));
  const metadata = new FakeMetadata(db, [DRUBLIC, WALL]);
  const log: Record<'debug' | 'info' | 'warn' | 'error', Mock> = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  /** One more store on the same library, as after a restart. */
  const another = () => new FileStore(db, settings, metadata, log as unknown as FastifyBaseLogger, { scanEveryMs: null, ...options });
  const store = another();
  const root = await store.folders.add(music);
  const files = () => db.select().from(musicFiles).orderBy(musicFiles.path).all();
  /** Track titles with the file each has, by its path in the music folder. */
  const linked = () => {
    const paths = new Map(files().map((f) => [f.id, path.relative(music, f.path).replaceAll('\\', '/')]));
    return Object.fromEntries(db.select().from(musicTracks).orderBy(musicTracks.id).all().map((t) => [t.title, t.fileId === null ? null : paths.get(t.fileId)]));
  };
  return { base, music, downloads, db, settings, metadata, log, store, another, root, files, linked };
}
