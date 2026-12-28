import type { FileHandle } from 'node:fs/promises';
import { type Edit, FIELDS, type Field, type Kept, type Layout, Unusual, type Values, digest, merged, splitNumber } from './fields.js';
import { readExactly } from './io.js';

const MAX_TAG = 64 * 1024 * 1024;
const NEW_PADDING = 4096;
/** How far into a file its first sound can be. Some have a few empty bytes there. */
const SEARCH = 64 * 1024;
const OWNER = 'http://musicbrainz.org';

type Version = 3 | 4;
interface Frame {
  id: string;
  /** As it is in the tag, in front of it the ten bytes that name it. Without unsynchronisation of the tag as a whole. */
  raw: Buffer;
  /** What it holds, or null when it is packed in a way that Offbeat does not open. */
  body: Buffer | null;
}

/** Which frames hold which fields. `about` is what tells frames with the same id apart. */
const GROUPS: { fields: Field[]; frames: { id: string; about?: string }[] }[] = [
  { fields: ['title'], frames: [{ id: 'TIT2' }] },
  { fields: ['artist'], frames: [{ id: 'TPE1' }] },
  { fields: ['albumArtist'], frames: [{ id: 'TPE2' }] },
  { fields: ['album'], frames: [{ id: 'TALB' }] },
  { fields: ['track', 'trackTotal'], frames: [{ id: 'TRCK' }] },
  { fields: ['disc', 'discTotal'], frames: [{ id: 'TPOS' }] },
  { fields: ['date'], frames: [{ id: 'TDRC' }, { id: 'TYER' }, { id: 'TDAT' }, { id: 'TIME' }] },
  { fields: ['recordingMbid'], frames: [{ id: 'UFID', about: OWNER }] },
  { fields: ['releaseMbid'], frames: [{ id: 'TXXX', about: 'MusicBrainz Album Id' }] },
  { fields: ['releaseGroupMbid'], frames: [{ id: 'TXXX', about: 'MusicBrainz Release Group Id' }] },
  { fields: ['artistMbid'], frames: [{ id: 'TXXX', about: 'MusicBrainz Artist Id' }] },
  { fields: ['albumArtistMbid'], frames: [{ id: 'TXXX', about: 'MusicBrainz Album Artist Id' }] },
  { fields: ['releaseTrackMbid'], frames: [{ id: 'TXXX', about: 'MusicBrainz Release Track Id' }] },
];
type Group = (typeof GROUPS)[number];

// Text ------------------------------------------------------------------------

function decode(encoding: number, bytes: Buffer): string {
  if (encoding === 3) return bytes.toString('utf8');
  if (encoding !== 1 && encoding !== 2) return bytes.toString('latin1');
  const swapped = encoding === 2 || (bytes[0] === 0xfe && bytes[1] === 0xff);
  const even = Buffer.from(bytes.subarray(0, bytes.length & ~1));
  return (swapped ? even.swap16() : even).toString('utf16le');
}

/** The values of a text frame. Every one of them can start with a byte order mark. */
const texts = (body: Buffer): string[] =>
  body.length
    ? decode(body[0]!, body.subarray(1))
        .split('\0')
        .map((value) => value.replace(/^[\ufeff\ufffe]/, '').trim())
        .filter(Boolean)
    : [];

const isLatin = (text: string) => [...text].every((char) => char.codePointAt(0)! <= 0xff);
/** Version 2.4 has UTF-8. Version 2.3 has only these two. */
function encode(version: Version, values: string[]): Buffer {
  const text = values.join('\0');
  if (version === 4) return Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
  if (isLatin(text)) return Buffer.concat([Buffer.from([0]), Buffer.from(text, 'latin1')]);
  return Buffer.concat([Buffer.from([1]), ...values.map((value, i) => Buffer.from(`${i ? '\0' : ''}\ufeff${value}`, 'utf16le'))]);
}

// Frames ----------------------------------------------------------------------

const syncsafe = (bytes: Buffer, at: number): number | null =>
  [0, 1, 2, 3].some((i) => bytes[at + i]! & 0x80) ? null : (bytes[at]! << 21) | (bytes[at + 1]! << 14) | (bytes[at + 2]! << 7) | bytes[at + 3]!;
const toSyncsafe = (n: number) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

/** Takes out the zeros that were put after every FF, so that no player takes a tag for sound. */
function resync(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[n++] = bytes[i]!;
    if (bytes[i] === 0xff && bytes[i + 1] === 0) i++;
  }
  return out.subarray(0, n);
}

/** What a frame holds, once whatever its flags say was done to it is undone. */
function open(version: Version, flags: number, body: Buffer): Buffer | null {
  if (version === 3) return flags & 0xe0 ? null : body;
  // Grouped, compressed, or encrypted.
  if (flags & 0x4c) return null;
  const inner = flags & 0x01 ? body.subarray(4) : body;
  return flags & 0x02 ? resync(inner) : inner;
}

const damaged = () => new Unusual('Its ID3 tag is damaged, so it was left alone.');

/** Real tags have a few dozen. Each takes memory, however small it is. */
const MAX_FRAMES = 10_000;
const MAX_TRAILERS = 10;

function parseFrames(version: Version, tag: Buffer, isUnsynced: boolean): Frame[] {
  const frames: Frame[] = [];
  let at = 0;
  while (at < tag.length && tag[at] !== 0) {
    const id = tag.toString('latin1', at, at + 4);
    if (at + 10 > tag.length || !/^[A-Z][A-Z0-9]{3}$/.test(id)) throw damaged();
    const size = version === 4 ? syncsafe(tag, at + 4) : tag.readUInt32BE(at + 4);
    if (size === null || at + 10 + size > tag.length) throw damaged();
    let raw = tag.subarray(at, at + 10 + size);
    if (isUnsynced && version === 4 && !(raw[9]! & 0x02)) {
      // The tag says it for all frames. Each one says it for itself from now on.
      raw = Buffer.from(raw);
      raw[9]! |= 0x02;
    }
    if (frames.length >= MAX_FRAMES) throw damaged();
    frames.push({ id, raw, body: open(version, raw[9]!, raw.subarray(10)) });
    at += 10 + size;
  }
  // Only empty room may follow. Anything else was not understood, and would be lost.
  if (tag.subarray(at).some((byte) => byte !== 0)) throw damaged();
  return frames;
}

/** What tells a TXXX or UFID frame apart from others. */
function aboutOf(frame: Frame): string {
  if (!frame.body?.length) return '';
  if (frame.id === 'UFID') return frame.body.toString('latin1', 0, Math.max(0, frame.body.indexOf(0)));
  if (frame.id !== 'TXXX') return '';
  return splitUser(frame.body).about;
}

/** The two texts of a TXXX frame. */
function splitUser(body: Buffer): { about: string; value: Buffer } {
  const encoding = body[0]!;
  const wide = encoding === 1 || encoding === 2;
  let end = 1;
  while (end < body.length && (body[end] !== 0 || (wide && body[end + 1] !== 0))) end += wide ? 2 : 1;
  return { about: decode(encoding, body.subarray(1, end)).replace(/^[\ufeff\ufffe]/, ''), value: Buffer.concat([body.subarray(0, 1), body.subarray(end + (wide ? 2 : 1))]) };
}

/** What a frame that is not ours says, to show a person. */
function sayOf({ id, body }: Frame): string | null {
  if (!body?.length || !id.startsWith('T')) return null;
  return texts(id === 'TXXX' ? splitUser(body).value : body).join('; ').slice(0, 200) || null;
}

function groupOf(frame: Frame): Group | null {
  return GROUPS.find((group) => group.frames.some(({ id, about }) => id === frame.id && (about === undefined || about.toLowerCase() === aboutOf(frame).toLowerCase()))) ?? null;
}

const makeFrame = (version: Version, id: string, body: Buffer): Buffer => {
  const size = Buffer.alloc(4);
  if (version === 4) toSyncsafe(body.length).copy(size);
  else size.writeUInt32BE(body.length);
  return Buffer.concat([Buffer.from(id), size, Buffer.from([0, 0]), body]);
};

function valuesOf(frames: Frame[]): Values {
  const values: Values = {};
  const textOf = (id: string) => {
    const frame = frames.find((f) => f.id === id);
    return frame?.body ? texts(frame.body) : [];
  };
  const keep = (field: Field, value: string[]) => {
    if (value.length) values[field] = value;
  };
  for (const { fields, frames: named } of GROUPS) {
    const [field, total] = fields as [Field, Field?];
    const { id, about } = named[0]!;
    if (field === 'date') {
      const [year] = textOf('TYER');
      const day = /^(\d\d)(\d\d)$/.exec(textOf('TDAT')[0] ?? '');
      const old = year && /^\d{4}$/.test(year) && day ? [`${year}-${day[2]}-${day[1]}`] : year ? [year] : [];
      keep(field, textOf('TDRC').length ? textOf('TDRC') : old);
    } else if (total) {
      const [number, of] = splitNumber(textOf(id)[0]);
      keep(field, number ? [number] : []);
      keep(total, of ? [of] : []);
    } else if (about === undefined) keep(field, textOf(id));
    else {
      const frame = frames.find((f) => f.id === id && aboutOf(f).toLowerCase() === about.toLowerCase());
      if (frame?.body) keep(field, id === 'UFID' ? [frame.body.toString('latin1', frame.body.indexOf(0) + 1).trim()].filter(Boolean) : texts(splitUser(frame.body).value));
    }
  }
  return values;
}

/** The frames that hold a group's fields. `had` are the ids the file used, so that no old date stays in another one. */
function writeGroup(version: Version, { fields, frames }: Group, values: Values, had: ReadonlySet<string>): Buffer[] {
  const [field, total] = fields as [Field, Field?];
  const { id, about } = frames[0]!;
  const text = (name: string, value: string[]) => (value.length ? [makeFrame(version, name, encode(version, value))] : []);
  if (field === 'date') {
    const date = values.date?.[0] ?? '';
    if (!date) return [];
    return [
      ...(version === 4 || had.has('TDRC') ? text('TDRC', [date]) : []),
      ...(version === 3 || had.has('TYER') ? text('TYER', [date.slice(0, 4)]) : []),
    ];
  }
  const value = values[field] ?? [];
  if (total) {
    const of = values[total]?.[0];
    return value[0] || of ? text(id, [`${value[0] ?? '0'}${of ? `/${of}` : ''}`]) : [];
  }
  if (about === undefined) return text(id, value);
  if (!value.length) return [];
  if (id === 'UFID') return [makeFrame(version, id, Buffer.concat([Buffer.from(`${OWNER}\0`), Buffer.from(value[0]!, 'latin1')]))];
  // Ids and their names are plain letters, so any encoding holds them.
  return [makeFrame(version, id, Buffer.concat([Buffer.from([version === 4 ? 3 : 0]), Buffer.from(`${about}\0${value.join('\0')}`, 'latin1')]))];
}

const pictureFrame = (version: Version, { body, mime }: NonNullable<Edit['cover']>) =>
  makeFrame(version, 'APIC', Buffer.concat([Buffer.from([0]), Buffer.from(`${mime}\0`), Buffer.from([3, 0]), body]));

// Sound -----------------------------------------------------------------------

const BITRATES = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const RATES = [44_100, 48_000, 32_000];

/** The length of the MPEG layer III frame that starts here, or null when none does. */
function frameLength(bytes: Buffer, at: number): number | null {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1]! >> 3) & 3; // 3 is MPEG 1, 2 is MPEG 2, 0 is MPEG 2.5
  const layer = (bytes[at + 1]! >> 1) & 3;
  const kbps = BITRATES[version === 3 ? 1 : 2][bytes[at + 2]! >> 4];
  const rate = RATES[(bytes[at + 2]! >> 2) & 3];
  if (version === 1 || layer !== 1 || !kbps || !rate) return null;
  const hz = rate / (version === 3 ? 1 : version === 2 ? 2 : 4);
  return Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / hz) + ((bytes[at + 2]! >> 1) & 1);
}

/** Whether there is sound where it should start. One frame alone can be chance, so the next one must be there too. */
function hasSound(bytes: Buffer, isWhole: boolean): boolean {
  for (let at = 0; at + 4 <= bytes.length; at++) {
    const length = frameLength(bytes, at);
    if (length && (frameLength(bytes, at + length) !== null || (isWhole && at + length >= bytes.length))) return true;
  }
  return false;
}

// Tags at the end -------------------------------------------------------------

/** Tags after the sound, from the last one back. */
interface Trailer {
  kind: 'ID3v1' | 'APE' | 'Lyrics3';
  bytes: Buffer;
}

async function readTrailers(file: FileHandle, start: number, size: number): Promise<{ trailers: Trailer[]; end: number }> {
  const trailers: Trailer[] = [];
  let end = size;
  const take = async (kind: Trailer['kind'], length: number) => {
    if (!Number.isInteger(length) || length <= 0 || end - length < start || length > MAX_TAG) return false;
    trailers.unshift({ kind, bytes: (await readExactly(file, end - length, length))! });
    end -= length;
    return true;
  };
  for (let again = true; again; ) {
    again = false;
    if (trailers.length > MAX_TRAILERS) throw new Unusual('It has a pile of tags at its end, which is not usual, so it was left alone.');
    const last = end - start >= 128 ? (await readExactly(file, end - 128, 128))! : null;
    if (!last) break;
    if (last.toString('latin1', 118, 121) === '3DI') throw new Unusual('It has an ID3 tag at its end, which is not usual, so it was left alone.');
    if (trailers.every((trailer) => trailer.kind !== 'ID3v1') && last.toString('latin1', 0, 3) === 'TAG') again = await take('ID3v1', 128);
    else if (last.toString('latin1', 96, 104) === 'APETAGEX') {
      const flags = last.readUInt32LE(96 + 20);
      again = await take('APE', last.readUInt32LE(96 + 12) + (flags & 0x80000000 ? 32 : 0));
      if (!again) throw new Unusual('Its APE tag is damaged, so it was left alone.');
    } else if (last.toString('latin1', 119) === 'LYRICS200') again = await take('Lyrics3', Number(last.toString('latin1', 113, 119)) + 15);
  }
  return { trailers, end };
}

const APE_FIELDS: Record<string, Field> = { title: 'title', artist: 'artist', 'album artist': 'albumArtist', albumartist: 'albumArtist', album: 'album', year: 'date', track: 'track', disc: 'disc' };

/** The fields an APE tag has values of its own for. */
function apeValues(bytes: Buffer): Values {
  const values: Values = {};
  let at = bytes.toString('latin1', 0, 8) === 'APETAGEX' ? 32 : 0;
  const count = bytes.readUInt32LE(bytes.length - 32 + 16);
  for (let i = 0; i < count; i++) {
    if (at + 8 > bytes.length - 32) throw new Unusual('Its APE tag is damaged, so it was left alone.');
    const size = bytes.readUInt32LE(at);
    const nameEnd = bytes.indexOf(0, at + 8);
    if (nameEnd === -1 || nameEnd + 1 + size > bytes.length - 32) throw new Unusual('Its APE tag is damaged, so it was left alone.');
    const field = APE_FIELDS[bytes.toString('latin1', at + 8, nameEnd).toLowerCase()];
    if (field) values[field] = bytes.toString('utf8', nameEnd + 1, nameEnd + 1 + size).split('\0').filter(Boolean);
    at = nameEnd + 1 + size;
  }
  return values;
}

/** The old tag of fixed size, saying the same as the new one as far as it can. Its comment and genre stay. */
function changeV1(bytes: Buffer, values: Values): Buffer {
  const out = Buffer.from(bytes);
  const put = (value: string[] | undefined, at: number, length: number) => {
    if (!value) return;
    const text = [...value.join(' / ').normalize('NFC')].map((char) => (char.codePointAt(0)! <= 0xff ? char : '?')).join('');
    out.fill(0, at, at + length);
    out.write(text.slice(0, length), at, 'latin1');
  };
  put(values.title, 3, 30);
  put(values.artist, 33, 30);
  put(values.album, 63, 30);
  put(values.date?.map((date) => date.slice(0, 4)), 93, 4);
  const track = Number(values.track?.[0]);
  if (out[125] === 0 && out[126] !== 0 && track > 0 && track < 256) out[126] = track;
  return out;
}

// The file --------------------------------------------------------------------

/** An MP3 file: usually an ID3v2 tag, then the sound, then sometimes older kinds of tags. */
export async function readMp3(file: FileHandle, size: number): Promise<Layout> {
  const head = await readExactly(file, 0, 10);
  if (!head) throw new Unusual('It is damaged or not really an MP3 file, so it was left alone.');
  let version: Version = 4;
  let frames: Frame[] = [];
  let start = 0;
  if (head.toString('latin1', 0, 3) === 'ID3') {
    const length = syncsafe(head, 6);
    const flags = head[5]!;
    if (head[3] === 2) throw new Unusual('It has an old kind of tag (ID3v2.2) that Offbeat does not write, so it was left alone.');
    if ((head[3] !== 3 && head[3] !== 4) || length === null) throw damaged();
    // An extended header, an experimental tag, or a footer.
    if (flags & 0x7f) throw new Unusual('Its ID3 tag uses rare features that Offbeat does not write, so it was left alone.');
    version = head[3];
    start = 10 + length;
    if (start > size || length > MAX_TAG) throw damaged();
    const tag = (await readExactly(file, 10, length))!;
    const isUnsynced = (flags & 0x80) !== 0;
    frames = parseFrames(version, isUnsynced && version === 3 ? resync(tag) : tag, isUnsynced);
  }
  if ((await readExactly(file, start, 3))?.toString('latin1') === 'ID3') throw new Unusual('It has more than one ID3 tag, which is not usual, so it was left alone.');
  const { trailers, end } = await readTrailers(file, start, size);
  const first = (await readExactly(file, start, Math.min(SEARCH, end - start)))!;
  if (!hasSound(first, end - start <= SEARCH)) throw new Unusual('It is damaged or not really an MP3 file, so it was left alone.');

  const managed = new Map(frames.map((frame) => [frame, groupOf(frame)]));
  if (frames.some((frame) => managed.get(frame) && !frame.body)) throw new Unusual('Its ID3 tag is compressed or encrypted, so it was left alone.');
  const others: Kept[] = frames.filter((frame) => !managed.get(frame) && frame.id !== 'APIC').map((frame) => ({ name: frame.id === 'TXXX' ? aboutOf(frame) || 'TXXX' : frame.id, digest: digest(frame.raw), value: sayOf(frame) }));
  for (const { kind, bytes } of trailers) if (kind !== 'ID3v1') others.push({ name: `${kind} tag`, digest: digest(bytes) });
  const old = trailers.find((trailer) => trailer.kind === 'ID3v1');
  const ape = trailers.filter((trailer) => trailer.kind === 'APE').map((trailer) => apeValues(trailer.bytes));

  return {
    values: valuesOf(frames),
    others,
    pictures: frames.filter((frame) => frame.id === 'APIC').map((frame) => ({ name: 'Picture', digest: digest(frame.raw) })),
    // Its comment and genre.
    fixed: old ? [{ name: 'ID3v1', digest: digest(old.bytes.subarray(97, 125), old.bytes.subarray(127)) }] : [],
    yearOnly: version === 3,
    conflict(set) {
      const says = (field: Field, value: string) => (field === 'track' || field === 'disc' ? splitNumber(value)[0] : field === 'date' ? value.slice(0, 4) : value);
      const differs = ape.some((values) => FIELDS.some((field) => set[field] && values[field]?.length && !values[field].some((value) => says(field, value) === says(field, set[field]![0] ?? ''))));
      return differs ? 'It has a second set of tags (APE) that says something else. Remove all other tags to write this file.' : null;
    },
    audio: { start, end },
    build(edit) {
      const values = merged(valuesOf(frames), edit.set);
      const had = new Set(frames.map((frame) => frame.id));
      const touched = new Set(GROUPS.filter((group) => group.fields.some((field) => edit.set[field])));
      const parts: Buffer[] = [];
      const written = new Set<Group>();
      const write = (group: Group) => {
        if (!written.has(group)) parts.push(...writeGroup(version, group, values, had));
        written.add(group);
      };
      for (const frame of frames) {
        const group = managed.get(frame);
        if (group && touched.has(group)) write(group);
        else if (group || frame.id === 'APIC' || !edit.clear) parts.push(frame.raw);
      }
      for (const group of touched) write(group);
      if (edit.cover) parts.push(pictureFrame(version, edit.cover));
      const needed = parts.reduce((sum, part) => sum + part.length, 10);
      // In the room there was, when it fits, so the sound stays where it is in the file.
      const total = needed <= start ? start : needed + NEW_PADDING;
      if (total - 10 > MAX_TAG) throw new Unusual('Its tags would be too large, so it was left alone.');
      const header = Buffer.concat([Buffer.from('ID3'), Buffer.from([version, 0, 0]), toSyncsafe(total - 10)]);
      const tail = trailers.flatMap(({ kind, bytes }) => (kind === 'ID3v1' ? [changeV1(bytes, values)] : edit.clear ? [] : [bytes]));
      return { head: Buffer.concat([header, ...parts, Buffer.alloc(total - needed)]), tail: Buffer.concat(tail) };
    },
  };
}
