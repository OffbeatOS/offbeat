import { type FileHandle, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { type AudioInfo, readAudio } from '../tags.js';
import { type Edit, type Field, type Kept, type Layout, Unusual, type Values, asJson, merged } from './fields.js';
import { readFlac } from './flac.js';
import { readMp3 } from './id3.js';
import { copyRange, sameRange, writeAll } from './io.js';

const READERS: Record<string, (file: FileHandle, size: number) => Promise<Layout>> = { '.flac': readFlac, '.mp3': readMp3 };
/** Two readings of a length can differ a little, since some are worked out from the size of the file. */
const SAME_LENGTH_MS = 100;

export interface Stamp {
  size: number;
  modifiedAt: number;
}

/** Whether tags can be written to files of this kind at all. */
export const canTag = (file: string) => path.extname(file).toLowerCase() in READERS;

async function layoutOf(file: FileHandle, name: string, size: number): Promise<Layout> {
  const read = READERS[path.extname(name).toLowerCase()];
  if (!read) throw new Unusual('Offbeat can write tags to FLAC and MP3 files only, so it was left alone.');
  return read(file, size);
}

/** Looks at the tags of a file. Throws Unusual when it is one that is better left alone. */
export async function inspect(file: string): Promise<Layout & Stamp> {
  const info = await lstat(file);
  if (!info.isFile()) throw new Unusual('It is a link, so it was left alone.');
  const handle = await open(file, 'r');
  try {
    return { ...(await layoutOf(handle, file, info.size)), size: info.size, modifiedAt: Math.trunc(info.mtimeMs) };
  } finally {
    await handle.close();
  }
}

/**
 * Writes `source` with its tags changed to a new file, `target`, and proves it
 * right: what is on disk then is read again, the sound must be the same byte for
 * byte, every tag that was not to change must be there still, and the new
 * tags must read back, here and by the reader that scans use. `source` is only ever
 * read. It can be shared with a torrent client, or be the only copy. Throws and
 * leaves `target` for the caller to clear when anything is off.
 */
export async function writeTagged(source: string, target: string, edit: Edit, expected: Stamp): Promise<AudioInfo> {
  const from = await open(source, 'r');
  try {
    const before = await from.stat();
    const isSame = (info: { size: number; mtimeMs: number }) => info.size === expected.size && Math.trunc(info.mtimeMs) === expected.modifiedAt;
    if (!isSame(before)) throw new Unusual('It changed meanwhile, so it was left alone.');
    const old = await layoutOf(from, source, before.size);
    const { head, tail } = old.build(edit);
    const sound = old.audio.end - old.audio.start;

    // Never over another file, and readable by whoever could read the old one.
    const to = await open(target, 'wx', before.mode & 0o777);
    try {
      await writeAll(to, head, 0);
      if (!(await copyRange(from, old.audio.start, old.audio.end, to, head.length))) throw new Unusual('It changed meanwhile, so it was left alone.');
      await writeAll(to, tail, head.length + sound);
      // What the process may not grant, like a stricter umask, is asked for by name.
      await to.chmod(before.mode & 0o777).catch(() => undefined);
      await to.sync();
    } finally {
      await to.close();
    }

    const written = await open(target, 'r');
    try {
      const { size } = await written.stat();
      const now = await layoutOf(written, source, size);
      const fits =
        size === head.length + sound + tail.length &&
        now.audio.start === head.length &&
        now.audio.end === head.length + sound &&
        (await sameRange(from, old.audio.start, written, now.audio.start, sound)) &&
        keptAll(old, now, edit) &&
        asJson(sorted(now.values)) === asJson(sorted(merged(old.values, edit.set)));
      if (!fits) throw wrong();
    } finally {
      await written.close();
    }
    const after = await lstat(source);
    if (!isSame(after) || after.mtimeMs !== before.mtimeMs || (await from.stat()).mtimeMs !== before.mtimeMs) throw new Unusual('It changed meanwhile, so it was left alone.');
  } finally {
    await from.close();
  }
  const [was, is] = [await readAudio(source), await readAudio(target)];
  if (!soundsSame(was, is) || !readsBack(edit.set, is)) throw wrong();
  return is;
}

const wrong = () => new Unusual('The new file did not come out right, so the old one was kept.');
const sorted = (values: Values) => Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1));

function keptAll(old: Layout, now: Layout, { clear, cover }: Edit): boolean {
  const same = (a: Kept[], b: Kept[]) => asJson(a) === asJson(b);
  const pictures = cover ? now.pictures.slice(0, -1) : now.pictures;
  return same(old.fixed, now.fixed) && same(old.pictures, pictures) && now.pictures.length === old.pictures.length + (cover ? 1 : 0) && same(clear ? [] : old.others, now.others);
}

function soundsSame(was: AudioInfo, is: AudioInfo): boolean {
  const length = Math.abs((was.tags.durationMs ?? 0) - (is.tags.durationMs ?? 0));
  return is.tags.readable && was.codec === is.codec && was.sampleRate === is.sampleRate && was.bitDepth === is.bitDepth && was.channels === is.channels && length <= SAME_LENGTH_MS;
}

/** Whether a scan would see the new tags. */
function readsBack(set: Values, { tags }: AudioInfo): boolean {
  const text = (value: string) => value.replace(/\0/g, '').trim().slice(0, 500);
  const says: Partial<Record<Field, string | number | null>> = {
    title: tags.title,
    artist: tags.artist,
    albumArtist: tags.albumArtist,
    album: tags.album,
    track: tags.track,
    trackTotal: tags.trackTotal,
    disc: tags.disc,
    discTotal: tags.discTotal,
    recordingMbid: tags.recordingMbid,
    releaseMbid: tags.releaseMbid,
    releaseGroupMbid: tags.releaseGroupMbid,
  };
  return (Object.entries(set) as [Field, string[]][]).every(([field, value]) => {
    if (!(field in says) || !value.length) return true;
    const said = String(says[field]);
    // In ID3v2.3 a slash parts two artists, so that reader takes "AC/DC" for two.
    return said === text(value[0]!) || (field === 'artist' && said === text(value[0]!.split('/')[0]!));
  });
}
