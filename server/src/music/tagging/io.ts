import type { FileHandle } from 'node:fs/promises';

const CHUNK = 1 << 20;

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

/** These bytes, or null when the file ends before them. */
export async function readExactly(file: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(length);
  return (await fill(file, buffer, position)) === length ? buffer : null;
}

export async function writeAll(file: FileHandle, buffer: Buffer, position: number): Promise<void> {
  for (let done = 0; done < buffer.length; ) done += (await file.write(buffer, done, buffer.length - done, position + done)).bytesWritten;
}

/** Copies part of one file into another. False when the source ends before that. */
export async function copyRange(from: FileHandle, start: number, end: number, to: FileHandle, position: number): Promise<boolean> {
  const buffer = Buffer.alloc(CHUNK);
  for (let at = start; at < end; ) {
    const part = buffer.subarray(0, Math.min(CHUNK, end - at));
    if ((await fill(from, part, at)) !== part.length) return false;
    await writeAll(to, part, position + at - start);
    at += part.length;
  }
  return true;
}

/** Whether two files hold the same bytes at these places. */
export async function sameRange(a: FileHandle, startA: number, b: FileHandle, startB: number, length: number): Promise<boolean> {
  const [x, y] = [Buffer.alloc(CHUNK), Buffer.alloc(CHUNK)];
  for (let at = 0; at < length; at += CHUNK) {
    const n = Math.min(CHUNK, length - at);
    const [p, q] = [x.subarray(0, n), y.subarray(0, n)];
    if ((await fill(a, p, startA + at)) !== n || (await fill(b, q, startB + at)) !== n || !p.equals(q)) return false;
  }
  return true;
}
