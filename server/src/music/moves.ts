import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, copyFile, link, lstat, mkdir, open, readdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { errorCode } from './paths.js';

/** Files Offbeat is still writing. The ending is not an audio one, so nothing plays or scans them. */
const TEMP_NAME = /^\.offbeat-[0-9a-f]{16}\.part$/;
const tempName = () => `.offbeat-${randomBytes(8).toString('hex')}.part`;
/** Disks and shares without hard links answer with one of these. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EINVAL', 'EACCES', 'UNKNOWN']);

/** The copy is not the size of the original, so it is not trusted. */
export class IncompleteCopy extends Error {}

/** Copies to a temporary name in `folder`, flushed to disk and checked. Leaves nothing behind when it fails. */
export async function copyToTemp(source: string, folder: string, expectedSize?: number): Promise<string> {
  const temp = path.join(folder, tempName());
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

/** Moves a file, to another disk too, never replacing anything. The original goes only once the copy is checked. */
export async function moveFile(from: string, to: string): Promise<string> {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    return await renameFree(from, to);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
  }
  await clearTemps(path.dirname(to));
  const temp = await copyToTemp(from, path.dirname(to));
  let target: string;
  try {
    target = await renameFree(temp, to);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await unlink(from);
  } catch (error) {
    // Still in its old place, so the copy is not needed.
    await unlink(target).catch(() => undefined);
    throw error;
  }
  return target;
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

/** Creates a folder and answers with the ones that were missing, deepest first, to undo it. */
export async function makeFolder(folder: string): Promise<string[]> {
  const missing: string[] = [];
  for (let at = path.resolve(folder); !(await exists(at)); at = path.dirname(at)) missing.push(at);
  await mkdir(folder, { recursive: true });
  return missing;
}

/** Removes a folder only when nothing is in it. */
export const removeIfEmpty = (folder: string) => rmdir(folder).catch(() => undefined);

/** Clears copies a crash left in a folder: only Offbeat's own temporary names. Files change one import at a time, so any that are there are left over. */
export async function clearTemps(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    if (!TEMP_NAME.test(name)) continue;
    const file = path.join(folder, name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile()) await rm(file, { force: true }).catch(() => undefined);
  }
}
