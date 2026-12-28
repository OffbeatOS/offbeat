import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, copyFile, link, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from './paths.js';

/** Files Offbeat is still writing. The ending is not an audio one, so nothing plays or scans them. */
const TEMP_NAME = /^\.offbeat-[0-9a-f]{16}\.part$/;
export const tempName = () => `.offbeat-${randomBytes(8).toString('hex')}.part`;
/** A real file on its way to a name that is still taken. Never cleared like a `.part`: it can be the only copy. */
export const parkedName = () => `.offbeat-${randomBytes(8).toString('hex')}.moving`;
/** Files Offbeat has in the works, which are nobody's business to move or count. */
export const isWorkFile = (name: string) => /^\.offbeat-[0-9a-f]{16}\.(part|moving)$/.test(name);
/** Disks and shares without hard links answer with one of these. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EINVAL', 'EACCES', 'UNKNOWN']);

/** The copy is not the size of the original, so it is not trusted. */
export class IncompleteCopy extends Error {}

/** Copies to a temporary name in `folder`, flushed to disk and checked. Leaves nothing behind when it fails. */
export async function copyToTemp(source: string, folder: string, expectedSize?: number, name = tempName()): Promise<string> {
  const temp = path.join(folder, name);
  try {
    await copyFile(source, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const handle = await open(temp, 'r+').catch((error: unknown) => {
      // A read-only original makes a read-only copy: fine, it just cannot be flushed by hand.
      if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') return null;
      throw error;
    });
    await handle?.sync().finally(() => handle.close());
    const [from, to] = await Promise.all([stat(source), stat(temp)]);
    if (from.size !== to.size || (expectedSize !== undefined && to.size !== expectedSize)) {
      throw new IncompleteCopy(`${path.basename(source)} did not copy completely`);
    }
    return temp;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Gives a file that must stay where it is (a torrent client is sharing it) a second, temporary
 * name in `folder`. That takes no room and no time. On another disk, or one without hard links, it
 * is copied instead.
 *
 * Both names are then one file, bytes and all: writing into the library's would damage what is
 * being shared. So nothing may ever write into a file of the library. To change one, write a new
 * file beside it and swap the names. Renaming and removing are fine, since they touch one name only.
 */
export async function linkToTemp(source: string, folder: string, expectedSize: number, name = tempName()): Promise<string> {
  const temp = path.join(folder, name);
  try {
    await link(source, temp);
  } catch (error) {
    const code = errorCode(error) ?? '';
    if (code !== 'EXDEV' && !NO_LINKS.has(code)) throw error;
    return copyToTemp(source, folder, expectedSize, name);
  }
  try {
    const info = await lstat(temp);
    // A link to a symbolic link is one more of those, which leads nowhere once the torrent is gone.
    if (!info.isFile()) {
      await rm(temp);
      return await copyToTemp(source, folder, expectedSize, name);
    }
    if (info.size !== expectedSize) throw new IncompleteCopy(`${path.basename(source)} is still changing`);
    return temp;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Gives a file its final name without ever replacing one that is there (EEXIST then). Same disk only. */
export async function renameNew(from: string, to: string): Promise<void> {
  try {
    // A plain rename silently replaces the target; a hard link refuses to.
    await link(from, to);
  } catch (error) {
    if (!NO_LINKS.has(errorCode(error) ?? '')) throw error;
    if (await exists(to)) throw Object.assign(new Error(`${to} is already there`), { code: 'EEXIST' });
    return rename(from, to);
  }
  try {
    await unlink(from);
  } catch (error) {
    await unlink(to).catch(() => undefined);
    throw error;
  }
}

/** The name itself, then with " (2)" and so on. */
function* names(file: string): Generator<string> {
  const { dir, name, ext } = path.parse(file);
  yield file;
  for (let n = 2; n < 1000; n++) yield path.join(dir, `${name} (${n})${ext}`);
}

/** Like `renameNew`, but adds a number until the name is free. Answers with the path used. */
export async function renameFree(from: string, to: string): Promise<string> {
  for (const target of names(to)) {
    try {
      await renameNew(from, target);
      return target;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  }
  throw new Error(`No free name for ${to}`);
}

/** Where `source` already is under this name or a numbered one, or null: an earlier try may have got that far. */
export async function findCopy(source: string, target: string): Promise<string | null> {
  for (const name of names(target)) {
    if (!(await exists(name))) return null;
    if (await sameContent(source, name)) return name;
  }
  return null;
}

/** Whether two files hold exactly the same bytes. False when either is missing. */
export async function sameContent(a: string, b: string): Promise<boolean> {
  const infos = await Promise.all([a, b].map((file) => lstat(file).catch(() => null)));
  if (!infos[0]?.isFile() || !infos[1]?.isFile() || infos[0].size !== infos[1].size) return false;
  const one = await open(a, 'r');
  try {
    const two = await open(b, 'r');
    try {
      const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
      for (let at = 0; ; ) {
        const [m, n] = [await fill(one, x, at), await fill(two, y, at)];
        if (m !== n || !x.subarray(0, m).equals(y.subarray(0, n))) return false;
        if (m < x.length) return true;
        at += m;
      }
    } finally {
      await two.close();
    }
  } finally {
    await one.close();
  }
}

/** Reads until the buffer is full or the file ends; one read can give less than asked. */
async function fill(file: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let have = 0;
  while (have < buffer.length) {
    const { bytesRead } = await file.read(buffer, have, buffer.length - have, position + have);
    if (!bytesRead) break;
    have += bytesRead;
  }
  return have;
}

/**
 * A time to give a file, in seconds, so that it reads back as the same millisecond. Aimed at the
 * middle of it: Linux rounds down what it is given, which often lands in the millisecond before.
 */
export const sameMillisecond = (ms: number) => (Math.trunc(ms) + 0.5) / 1000;

/**
 * Moves a file to exactly this name, on another disk too, never replacing
 * anything (EEXIST then). The original goes only once the copy is checked.
 */
export async function moveExact(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    return await renameNew(from, to);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
  }
  if (await exists(to)) throw Object.assign(new Error(`${to} is already there`), { code: 'EEXIST' });
  await clearTemps(path.dirname(to));
  const { atime, mtimeMs } = await lstat(from);
  const temp = await copyToTemp(from, path.dirname(to));
  try {
    // The original is deleted after this, so its size alone does not prove the copy.
    if (!(await sameContent(from, temp))) throw new IncompleteCopy(`${path.basename(from)} did not copy completely`);
    // A moved file keeps its time, so a scan still knows it. Not every disk allows it, and nothing depends on it.
    await utimes(temp, atime, sameMillisecond(mtimeMs)).catch(() => undefined);
    await renameNew(temp, to);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await unlink(from);
  } catch (error) {
    // Still in its old place, so the copy is not needed.
    await unlink(to).catch(() => undefined);
    throw error;
  }
}

/** One name for a file however it is written, for disks that ignore case or accent forms. */
export const nameKey = (file: string) => path.resolve(file).normalize('NFC').toLowerCase();

/** The first free name for a file: itself, or with a number. `taken` names count as used, `vacated` ones as free. */
export async function freeName(file: string, taken: ReadonlySet<string>, vacated: ReadonlySet<string> = new Set()): Promise<string> {
  for (const name of names(file)) {
    const key = nameKey(name);
    if (!taken.has(key) && (vacated.has(key) || !(await exists(name)))) return name;
  }
  throw new Error(`No free name for ${file}`);
}

/** Whether two names lead to one directory entry, as "A.flac" and "a.flac" do on some disks. A hard link is not that. */
export async function sameEntry(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([realpath(a), realpath(b)]);
  return x === y;
}

/** The path as the disk writes it, when it already has these folders in other upper and lower case. */
export async function asOnDisk(file: string, root: string): Promise<string> {
  for (let folder = path.dirname(file); nameKey(folder) !== nameKey(root) && folder !== path.dirname(folder); folder = path.dirname(folder)) {
    let real: string;
    try {
      real = path.relative(await realpath(root), await realpath(folder));
    } catch {
      continue; // not there yet
    }
    const own = path.join(root, real);
    // Anything but another way to write it is a link, which is judged elsewhere.
    return nameKey(own) === nameKey(folder) ? path.join(own, path.relative(folder, file)) : file;
  }
  return file;
}

/** Makes sure a folder's new and changed names survive a power cut. Windows and some shares cannot, and do without. */
export async function syncFolder(folder: string): Promise<void> {
  try {
    const handle = await open(folder, 'r');
    await handle.sync().finally(() => handle.close());
  } catch {
    // Best effort.
  }
}

export async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false;
    throw error;
  }
}

/** Removes a folder only when nothing is in it. Answers whether it is gone. */
export const removeIfEmpty = (folder: string): Promise<boolean> =>
  rmdir(folder).then(
    () => true,
    () => false,
  );

/** Clears copies a crash left in a folder: only Offbeat's own temporary names. Files change one import at a time, so any that are there are left over. */
export async function clearTemps(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    if (!TEMP_NAME.test(name)) continue;
    const file = path.join(folder, name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile()) await rm(file, { force: true }).catch(() => undefined);
  }
}
