import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { type Edit, type Known, editFor } from '../src/music/tagging/fields.js';
import { inspect, writeTagged } from '../src/music/tagging/write.js';
import { readAudio } from '../src/music/tags.js';
import { DRUBLIC, NOFX } from './fake-metadata.js';

/** Parts of FLAC and MP3 files, to put together ones that are out of the ordinary. */

export const le32 = (n: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(n);
  return out;
};
export const be32 = (n: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};
const syncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

export const latin = (text: string) => Buffer.from(text, 'latin1');
/** Sound that holds every byte, and things that look like tags. */
export const NOISE = Buffer.concat([Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 7) & 0xff)), latin('ID3TAGfLaCAPETAGEX')]);

export interface Block {
  type: number;
  body: Buffer;
}
export const comments = (list: (string | Buffer)[], vendor = 'someone') =>
  Buffer.concat([le32(vendor.length), Buffer.from(vendor), le32(list.length), ...list.flatMap((c) => [le32(Buffer.from(c as string).length), Buffer.from(c as string)])]);
export function streamInfo(seconds = 3): Buffer {
  const info = Buffer.alloc(34, 7);
  info.writeUInt16BE(4096, 0);
  info.writeUInt16BE(4096, 2);
  info.writeBigUInt64BE((44_100n << 44n) | (1n << 41n) | (15n << 36n) | BigInt(seconds * 44_100), 10);
  return info;
}
export const flacOf = (blocks: Block[], sound = Buffer.concat([Buffer.from([0xff, 0xf8]), NOISE])) =>
  Buffer.concat([latin('fLaC'), ...blocks.flatMap(({ type, body }, i) => [Buffer.from([type | (i === blocks.length - 1 ? 0x80 : 0)]), be32(body.length).subarray(1), body]), sound]);
/** The blocks of a FLAC file, and its sound. */
export function flacParts(file: Buffer): { blocks: Block[]; sound: Buffer } {
  const blocks: Block[] = [];
  let at = 4;
  for (let last = false; !last; ) {
    last = file[at]! >= 0x80;
    const length = file.readUIntBE(at + 1, 3);
    blocks.push({ type: file[at]! & 0x7f, body: file.subarray(at + 4, at + 4 + length) });
    at += 4 + length;
  }
  return { blocks, sound: file.subarray(at) };
}
export function commentList(body: Buffer): string[] {
  const out: string[] = [];
  let at = 4 + body.readUInt32LE(0);
  const count = body.readUInt32LE(at);
  at += 4;
  for (let i = 0; i < count; i++) {
    const length = body.readUInt32LE(at);
    out.push(body.toString('utf8', at + 4, at + 4 + length));
    at += 4 + length;
  }
  return out;
}

/** Twenty real MP3 frame headers (128 kbps, 44.1 kHz), with noise in them. */
export const MP3_SOUND = (() => {
  const frame = Buffer.alloc(417);
  NOISE.copy(frame, 4);
  Buffer.from([0xff, 0xfb, 0x90, 0]).copy(frame);
  return Buffer.concat(Array.from({ length: 20 }, () => frame));
})();
export const frame = (version: 3 | 4, id: string, body: Buffer, flags = 0) => Buffer.concat([latin(id), version === 4 ? syncsafe(body.length) : be32(body.length), Buffer.from([0, flags]), body]);
export const text = (value: string) => Buffer.concat([Buffer.from([0]), latin(value)]);
export const id3 = (version: number, content: Buffer, flags = 0) => Buffer.concat([latin('ID3'), Buffer.from([version, 0, flags]), syncsafe(content.length), content]);
/** Zeros after every FF, as old players want it. */
export const unsync = (bytes: Buffer) => Buffer.from([...bytes].flatMap((b) => (b === 0xff ? [0xff, 0] : [b])));
export function id3v1(title: string, comment = 'my comment'): Buffer {
  const out = Buffer.alloc(128);
  out.write(`TAG${title}`, 0, 'latin1');
  out.write(comment, 97, 'latin1');
  out[126] = 9;
  out[127] = 17;
  return out;
}
export function ape(items: Record<string, string>): Buffer {
  const body = Buffer.concat(Object.entries(items).flatMap(([name, value]) => [le32(Buffer.from(value).length), le32(0), latin(`${name}\0`), Buffer.from(value)]));
  const mark = (flags: number) => Buffer.concat([latin('APETAGEX'), le32(2000), le32(body.length + 32), le32(Object.keys(items).length), le32(flags >>> 0), Buffer.alloc(8)]);
  return Buffer.concat([mark(0xa0000000), body, mark(0x80000000)]);
}
export interface Id3Tag {
  version: number;
  size: number;
  frames: { id: string; flags: number; body: Buffer }[];
  rest: Buffer;
}
export function id3Parts(file: Buffer): Id3Tag {
  const safe = (at: number) => (file[at]! << 21) | (file[at + 1]! << 14) | (file[at + 2]! << 7) | file[at + 3]!;
  const size = safe(6);
  const frames: Id3Tag['frames'] = [];
  for (let at = 10; at < 10 + size && file[at] !== 0; ) {
    const length = file[3] === 4 ? safe(at + 4) : file.readUInt32BE(at + 4);
    frames.push({ id: file.toString('latin1', at, at + 4), flags: file[at + 9]!, body: file.subarray(at + 10, at + 10 + length) });
    at += 10 + length;
  }
  return { version: file[3]!, size, frames, rest: file.subarray(10 + size) };
}

/** The first track of Punk in Drublic. */
export const KNOWN: Known = {
  album: { title: DRUBLIC.title, mbid: DRUBLIC.mbid, releaseDate: DRUBLIC.date!, releaseMbid: DRUBLIC.releases[0]!.mbid },
  artist: NOFX,
  tracks: [1, 2, 3].map((position) => ({ medium: 1, position })),
  track: { medium: 1, position: 1, title: 'Linoleum', recordingMbid: DRUBLIC.releases[0]!.tracks[0]!.recording! },
};
export const know = (over: { title?: string; track?: null } = {}): Known => ({ ...KNOWN, track: over.track === null ? null : { ...KNOWN.track!, ...(over.title ? { title: over.title } : {}) } });

/** Writes what the library knows into a copy, and answers with it. The file itself must stay as it is. */
export async function tag(file: string, { known = KNOWN, clear = false, cover = null }: { known?: Known } & Partial<Pick<Edit, 'clear' | 'cover'>> = {}) {
  const before = readFileSync(file);
  const layout = await inspect(file);
  const target = path.join(path.dirname(file), '.offbeat-0123456789abcdef.part');
  const info = await writeTagged(file, target, { set: editFor(layout, known), clear, cover }, layout);
  expect(readFileSync(file).equals(before)).toBe(true);
  // Writing it again has nothing to do.
  expect(info).toEqual(await readAudio(target));
  return { target, info, bytes: readFileSync(target), layout };
}
