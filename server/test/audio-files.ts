import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Small but valid audio files, made in code so no test needs ffmpeg. */

export interface TestTags {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  date?: string;
  track?: number;
  trackTotal?: number;
  disc?: number;
  discTotal?: number;
  recording?: string;
  release?: string;
  releaseGroup?: string;
}

const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** What every frame of FLAC sound starts with. */
const SYNC = Buffer.from([0xff, 0xf8]);

/** A FLAC header with real sound details and Vorbis comments. `fill` makes otherwise equal files differ. */
export function flac(tags: TestTags = {}, { seconds = 3, sampleRate = 44_100, bits = 16, fill = 0 } = {}): Buffer {
  const info = Buffer.alloc(34);
  info.writeUInt16BE(4096, 0);
  info.writeUInt16BE(4096, 2);
  const samples = Math.round(seconds * sampleRate);
  const packed = (BigInt(sampleRate) << 44n) | (1n << 41n) | (BigInt(bits - 1) << 36n) | BigInt(samples);
  info.writeBigUInt64BE(packed, 10);
  const comments = Object.entries({
    TITLE: tags.title,
    ARTIST: tags.artist,
    ALBUMARTIST: tags.albumArtist,
    ALBUM: tags.album,
    DATE: tags.date,
    TRACKNUMBER: tags.track,
    TRACKTOTAL: tags.trackTotal,
    DISCNUMBER: tags.disc,
    DISCTOTAL: tags.discTotal,
    MUSICBRAINZ_TRACKID: tags.recording,
    MUSICBRAINZ_ALBUMID: tags.release,
    MUSICBRAINZ_RELEASEGROUPID: tags.releaseGroup,
  })
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => Buffer.from(`${name}=${value}`));
  const comment = Buffer.concat([uint32(4), Buffer.from('test'), uint32(comments.length), ...comments.flatMap((c) => [uint32(c.length), c])]);
  const block = (type: number, last: boolean, body: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    head[0] = type | (last ? 0x80 : 0);
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([Buffer.from('fLaC'), block(0, false, info), block(4, true, comment), SYNC, Buffer.alloc(598, fill)]);
}

/** Constant bitrate MP3 frames of silence with an ID3v2.4 tag; about 26 ms each. */
export function mp3(tags: TestTags = {}, { kbps = 320, frames = 115, fill = 0 }: { kbps?: 128 | 320; frames?: number; fill?: number } = {}): Buffer {
  const text = (id: string, value: string | number | undefined) => {
    if (value === undefined) return Buffer.alloc(0);
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(String(value))]);
    return Buffer.concat([Buffer.from(id), Buffer.from([0, 0, body.length >> 7, body.length & 0x7f, 0, 0]), body]);
  };
  const body = Buffer.concat([text('TIT2', tags.title), text('TPE1', tags.artist), text('TPE2', tags.albumArtist), text('TALB', tags.album), text('TRCK', tags.track), text('TPOS', tags.disc)]);
  const head = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, (body.length >> 7) & 0x7f, body.length & 0x7f]);
  const frame = Buffer.alloc(Math.floor((144 * kbps * 1000) / 44_100), fill);
  Buffer.from([0xff, 0xfb, kbps === 320 ? 0xe0 : 0x90, 0]).copy(frame);
  return Buffer.concat([head, body, ...Array.from({ length: frames }, () => frame)]);
}

export function put(file: string, content: Buffer | string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
