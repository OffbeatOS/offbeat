import type { FileHandle } from 'node:fs/promises';
import { type Edit, type Field, type Kept, type Layout, Unusual, type Values, digest, imageSize, merged, splitNumber } from './fields.js';
import { readExactly } from './io.js';

const PADDING = 1;
const COMMENTS = 4;
const PICTURE = 6;
/** What a block's three bytes of length can say. */
const MAX_BLOCK = 0xffffff;
/** More than any real album needs. Beyond it something is wrong with the file. */
const MAX_HEAD = 64 * 1024 * 1024;
/** Added when the tags outgrow their place, so the next change does not have to move the sound. */
const NEW_PADDING = 8192;

/** The names for each field: ours first, then others in use, which get the same value where a file has them. */
export const NAMES: Record<Field, string[]> = {
  title: ['TITLE'],
  artist: ['ARTIST'],
  albumArtist: ['ALBUMARTIST', 'ALBUM ARTIST'],
  album: ['ALBUM'],
  track: ['TRACKNUMBER'],
  trackTotal: ['TRACKTOTAL', 'TOTALTRACKS'],
  disc: ['DISCNUMBER'],
  discTotal: ['DISCTOTAL', 'TOTALDISCS'],
  date: ['DATE'],
  recordingMbid: ['MUSICBRAINZ_TRACKID'],
  releaseMbid: ['MUSICBRAINZ_ALBUMID'],
  releaseGroupMbid: ['MUSICBRAINZ_RELEASEGROUPID'],
  artistMbid: ['MUSICBRAINZ_ARTISTID'],
  albumArtistMbid: ['MUSICBRAINZ_ALBUMARTISTID'],
  releaseTrackMbid: ['MUSICBRAINZ_RELEASETRACKID'],
};
const FIELD_OF = new Map(Object.entries(NAMES).flatMap(([field, names]) => names.map((name) => [name, field as Field])));

interface Comment {
  /** In capitals, since case does not matter. */
  name: string;
  raw: Buffer;
}
export interface Comments {
  vendor: Buffer;
  list: Comment[];
}

export function parseComments(body: Buffer): Comments {
  let at = 0;
  const take = () => {
    if (at + 4 > body.length) throw new Unusual('Its tags are damaged, so it was left alone.');
    const length = body.readUInt32LE(at);
    at += 4;
    if (at + length > body.length) throw new Unusual('Its tags are damaged, so it was left alone.');
    at += length;
    return body.subarray(at - length, at);
  };
  const vendor = take();
  if (at + 4 > body.length) throw new Unusual('Its tags are damaged, so it was left alone.');
  const count = body.readUInt32LE(at);
  at += 4;
  const list: Comment[] = [];
  for (let i = 0; i < count; i++) {
    const raw = take();
    const equals = raw.indexOf(0x3d);
    list.push({ name: (equals === -1 ? raw : raw.subarray(0, equals)).toString('latin1').toUpperCase(), raw });
  }
  if (at !== body.length) throw new Unusual('Its tags are damaged, so it was left alone.');
  return { vendor, list };
}

const uint32 = (n: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(n);
  return out;
};
const joined = ({ vendor, list }: Comments) => Buffer.concat([uint32(vendor.length), vendor, uint32(list.length), ...list.flatMap(({ raw }) => [uint32(raw.length), raw])]);

const valueOf = ({ raw }: Comment) => raw.subarray(raw.indexOf(0x3d) + 1).toString('utf8').trim();

export function valuesOf({ list }: Comments): Values {
  const values: Values = {};
  const read = (field: Field) => {
    // The first name that is there. The others say the same, or are older.
    for (const name of NAMES[field]) {
      const found = list.filter((comment) => comment.name === name && comment.raw.includes(0x3d)).map(valueOf).filter(Boolean);
      if (found.length) return found;
    }
    return [];
  };
  for (const field of Object.keys(NAMES) as Field[]) {
    const found = read(field);
    if (found.length) values[field] = found;
  }
  // "3/12" in one tag is as good as two.
  for (const [field, total] of [['track', 'trackTotal'], ['disc', 'discTotal']] as const) {
    const [number, of] = splitNumber(values[field]?.[0]);
    if (number) values[field] = [number];
    else delete values[field];
    const own = splitNumber(values[total]?.[0])[0] ?? of;
    if (own) values[total] = [own];
    else delete values[total];
  }
  return values;
}

export const othersOf = ({ list }: Comments): Kept[] => list.filter((comment) => !FIELD_OF.has(comment.name)).map((comment) => ({ name: comment.name, digest: digest(comment.raw), value: valueOf(comment).slice(0, 200) }));

/** The comments with the change made. What is not touched keeps its bytes and its place. */
export function changeComments(comments: Comments, { set, clear }: Pick<Edit, 'set' | 'clear'>): Buffer {
  const now = valuesOf(comments);
  const then = merged(now, set);
  const touched = new Set(Object.keys(set) as Field[]);
  // Both halves of "3/12" are written when either changes.
  for (const [field, total] of [['track', 'trackTotal'], ['disc', 'discTotal']] as const) {
    const isBoth = comments.list.some((comment) => comment.name === NAMES[field][0] && comment.raw.includes(0x2f));
    if (isBoth && (touched.has(field) || touched.has(total))) touched.add(field).add(total);
  }
  const written = new Set<Field>();
  const list: Comment[] = [];
  const had = new Set(comments.list.map((comment) => comment.name));
  const write = (field: Field) => {
    if (written.has(field)) return;
    written.add(field);
    for (const [i, name] of NAMES[field].entries()) {
      if (i > 0 && !had.has(name)) continue;
      for (const value of then[field] ?? []) list.push({ name, raw: Buffer.from(`${name}=${value}`) });
    }
  };
  for (const comment of comments.list) {
    const field = FIELD_OF.get(comment.name);
    if (!field) {
      if (!clear) list.push(comment);
    } else if (touched.has(field)) write(field);
    else list.push(comment);
  }
  for (const field of touched) write(field);
  return joined({ vendor: comments.vendor, list });
}

/** A picture as FLAC keeps it, and Ogg files in base64. */
export function pictureBlock({ body, mime }: NonNullable<Edit['cover']>): Buffer {
  const { width, height } = imageSize(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(3, 0); // the front cover
  head.writeUInt32BE(mime.length, 4);
  const about = Buffer.alloc(24);
  about.writeUInt32BE(width, 4);
  about.writeUInt32BE(height, 8);
  about.writeUInt32BE(width ? 24 : 0, 12);
  about.writeUInt32BE(body.length, 20);
  return Buffer.concat([head, Buffer.from(mime), about, body]);
}

/** A FLAC file: "fLaC", blocks that describe it, then the sound. */
/** Real files have about five. Each takes memory, however small it is. */
const MAX_BLOCKS = 1000;

export async function readFlac(file: FileHandle, size: number): Promise<Layout> {
  const mark = await readExactly(file, 0, 4);
  if (mark?.toString('latin1', 0, 3) === 'ID3') throw new Unusual('It is a FLAC file with an ID3 tag in front, which is not usual, so it was left alone.');
  if (mark?.toString('latin1') !== 'fLaC') throw new Unusual('It is damaged or not really a FLAC file, so it was left alone.');
  const damaged = () => new Unusual('It is damaged, so it was left alone.');
  const blocks: { type: number; body: Buffer }[] = [];
  let at = 4;
  for (let last = false; !last; ) {
    const head = await readExactly(file, at, 4);
    if (!head) throw damaged();
    last = (head[0]! & 0x80) !== 0;
    const type = head[0]! & 0x7f;
    const length = head.readUIntBE(1, 3);
    if (type === 127 || at + 4 + length > size || at + length > MAX_HEAD) throw damaged();
    // The room left for tags says nothing, and can be large.
    const body = type === PADDING ? Buffer.alloc(0) : await readExactly(file, at + 4, length);
    if (!body) throw damaged();
    if (blocks.push({ type, body }) > MAX_BLOCKS) throw damaged();
    at += 4 + length;
  }
  const sync = await readExactly(file, at, 2);
  if (blocks[0]!.type !== 0 || blocks[0]!.body.length !== 34 || sync?.[0] !== 0xff || (sync[1]! & 0xfe) !== 0xf8) throw damaged();
  const tags = blocks.filter((block) => block.type === COMMENTS);
  if (tags.length > 1) throw new Unusual('It has more than one set of tags, which is not usual, so it was left alone.');
  const comments: Comments = tags[0] ? parseComments(tags[0].body) : { vendor: Buffer.from('Offbeat'), list: [] };
  const start = at;

  return {
    values: valuesOf(comments),
    others: othersOf(comments),
    pictures: blocks.filter((block) => block.type === PICTURE).map(({ body }) => ({ name: 'Picture', digest: digest(body) })),
    fixed: blocks.filter((block) => ![PADDING, COMMENTS, PICTURE].includes(block.type)).map(({ type, body }) => ({ name: `Block ${type}`, digest: digest(body) })),
    yearOnly: false,
    conflict: () => null,
    audio: { start, end: size },
    build(edit) {
      const written = { type: COMMENTS, body: changeComments(comments, edit) };
      const now = blocks.filter((block) => block.type !== PADDING).map((block) => (block.type === COMMENTS ? written : block));
      if (!tags[0]) now.splice(1, 0, written);
      if (edit.cover) now.push({ type: PICTURE, body: pictureBlock(edit.cover) });
      if (now.some((block) => block.body.length > MAX_BLOCK)) throw new Unusual('Its tags would be larger than a FLAC file allows, so it was left alone.');
      const needed = now.reduce((sum, block) => sum + 4 + block.body.length, 4);
      // In the room there was, when it fits, so the sound stays where it is in the file.
      const spare = start - needed;
      if (spare >= 4 && spare - 4 <= MAX_BLOCK) now.push({ type: PADDING, body: Buffer.alloc(spare - 4) });
      else if (spare !== 0) now.push({ type: PADDING, body: Buffer.alloc(NEW_PADDING) });
      const parts = now.map(({ type, body }, i) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(body.length);
        head[0] = type | (i === now.length - 1 ? 0x80 : 0);
        return Buffer.concat([head, body]);
      });
      return { head: Buffer.concat([mark, ...parts]), tail: Buffer.alloc(0) };
    },
  };
}
