import { mkdirSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { moveExact, sameMillisecond } from '../src/music/moves.js';
import { put } from './audio-files.js';
import { disk, fail } from './broken-disk.js';
import { tempFolder } from './music-helpers.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

it('keeps the time of a file that moves to another disk, to the millisecond', async () => {
  const base = tempFolder();
  const [here, there] = ['here', 'there'].map((name) => path.join(base, name)) as [string, string];
  for (const folder of [here, there]) mkdirSync(folder);
  disk.before = (op, from, to) => {
    if ((op === 'link' || op === 'rename') && from!.startsWith(here) !== to!.startsWith(here)) fail('EXDEV');
  };
  const start = Date.UTC(2026, 11, 28, 3, 13);
  // Enough of them, since only some times were ever off.
  for (let i = 0; i < 40; i++) {
    const time = start + i * 7;
    const file = put(path.join(here, `${i}.flac`), 'sound');
    utimesSync(file, new Date(), sameMillisecond(time));
    await moveExact(file, path.join(there, `${i}.flac`));
    expect(Math.trunc(statSync(path.join(there, `${i}.flac`)).mtimeMs)).toBe(time);
  }
});
