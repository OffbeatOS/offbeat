import { createHash } from 'node:crypto';
import type { ReleaseFile } from './release-file.js';

/** Not a torrent, or one that is damaged. */
export class BadTorrent extends Error {}

const MAX_DEPTH = 64;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * The ids a torrent client can know a torrent by, in lower case: its info hash, and for one made
 * in both versions of the format the newer hash too, cut to the same length as clients do. Known
 * before it is sent, so it can be looked for whatever happens on the way.
 */
export function torrentIds(file: ReleaseFile): string[] {
  if (file.kind === 'nzb') throw new BadTorrent('This is not a torrent');
  const ids = file.kind === 'magnet' ? magnetIds(file.uri) : fileIds(Buffer.from(file.content));
  if (!ids.length) throw new BadTorrent(file.kind === 'magnet' ? 'The magnet link names no torrent' : 'The torrent file is damaged');
  return ids;
}

function magnetIds(uri: string): string[] {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return [];
  }
  if (url.protocol !== 'magnet:') return [];
  const ids = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!/^xt(\.\d+)?$/i.test(key)) continue;
    const v1 = /^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$/i.exec(value)?.[1];
    const v2 = /^urn:btmh:1220([0-9a-f]{64})$/i.exec(value)?.[1];
    if (v1) ids.add(v1.length === 40 ? v1.toLowerCase() : fromBase32(v1));
    if (v2) ids.add(v2.slice(0, 40).toLowerCase());
  }
  return [...ids];
}

function fromBase32(text: string): string {
  let bits = '';
  for (const char of text.toUpperCase()) bits += BASE32.indexOf(char).toString(2).padStart(5, '0');
  return bits.replace(/.{4}/g, (four) => Number.parseInt(four, 2).toString(16));
}

function fileIds(data: Buffer): string[] {
  let info: Buffer | null = null;
  entries(data, 0, (key, from, to) => {
    if (key === 'info') info = data.subarray(from, to);
  });
  if (!info) return [];
  const keys = new Set<string>();
  entries(info, 0, (key) => keys.add(key));
  const ids: string[] = [];
  if (keys.has('pieces')) ids.push(createHash('sha1').update(info).digest('hex'));
  if (keys.has('file tree')) ids.push(createHash('sha256').update(info).digest('hex').slice(0, 40));
  return ids;
}

/** Goes over a dictionary, telling where each value starts and ends. Answers where the dictionary ends. */
function entries(data: Buffer, at: number, each: (key: string, from: number, to: number) => void, depth = 0): number {
  if (data[at] !== 0x64) throw new BadTorrent('This is not a torrent file');
  at++;
  while (data[at] !== 0x65) {
    const [from, to] = text(data, at);
    const end = skip(data, to, depth + 1);
    each(data.toString('latin1', from, to), to, end);
    at = end;
  }
  return at + 1;
}

/** Where the value that starts here ends. */
function skip(data: Buffer, at: number, depth: number): number {
  if (depth > MAX_DEPTH) throw new BadTorrent('The torrent file is damaged');
  if (data[at] === 0x64) return entries(data, at, () => undefined, depth);
  if (data[at] === 0x69) {
    const end = data.indexOf(0x65, at);
    if (end === -1 || !/^-?\d{1,20}$/.test(data.toString('latin1', at + 1, end))) throw new BadTorrent('The torrent file is damaged');
    return end + 1;
  }
  if (data[at] === 0x6c) {
    at++;
    while (data[at] !== 0x65) at = skip(data, at, depth + 1);
    return at + 1;
  }
  return text(data, at)[1];
}

/** Where the text that starts here (`4:spam`) has its first and last character. */
function text(data: Buffer, at: number): [number, number] {
  const colon = data.subarray(at, at + 12).indexOf(0x3a);
  const length = colon > 0 ? data.toString('latin1', at, at + colon) : '';
  const from = at + colon + 1;
  if (!/^\d+$/.test(length) || from + Number(length) > data.length) throw new BadTorrent('The torrent file is damaged');
  return [from, from + Number(length)];
}
