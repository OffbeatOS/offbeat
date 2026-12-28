import { createHash } from 'node:crypto';
import type { MusicAlbum, MusicArtist, MusicTrack } from '../contracts.js';

/** What Offbeat writes into files. Everything else in them belongs to someone else. */
export const FIELDS = [
  'title',
  'artist',
  'albumArtist',
  'album',
  'track',
  'trackTotal',
  'disc',
  'discTotal',
  'date',
  'recordingMbid',
  'releaseMbid',
  'releaseGroupMbid',
  'artistMbid',
  'albumArtistMbid',
  /** Never written. It names a track of one edition, so it goes when the edition changes. */
  'releaseTrackMbid',
] as const;
export type Field = (typeof FIELDS)[number];
/** Several values where a file has them, like two artists. */
export type Values = Partial<Record<Field, string[]>>;

/** A file whose tags are left alone, and why, for the person who asked. */
export class Unusual extends Error {}

export interface Cover {
  body: Buffer;
  mime: 'image/jpeg' | 'image/png';
}

/** A change to the tags of one file. */
export interface Edit {
  /** Only what differs from what the file says now. An empty list removes it. */
  set: Values;
  cover: Cover | null;
  /** Also drop all tags that are not Offbeat's. Pictures stay. */
  clear: boolean;
}

/** One tag that is not Offbeat's, or a picture: its name, and a digest of its bytes to see that it stays the same. */
export interface Kept {
  name: string;
  digest: string;
  /** What it says, when it is text. */
  value?: string | null;
}

/** Where things are in one file. */
export interface Layout {
  values: Values;
  others: Kept[];
  pictures: Kept[];
  /** Parts of the file that describe its sound, which stay whatever is asked. */
  fixed: Kept[];
  /** Holds only a year where the others hold a date. */
  yearOnly: boolean;
  /** Why this file can only be written when all other tags go, or null. Asked with what it would say. */
  conflict(set: Values): string | null;
  /** The bytes that hold the sound. They are copied as they are. */
  audio: { start: number; end: number };
  /** What goes before and after the sound with the change made. */
  build(edit: Edit): { head: Buffer; tail: Buffer };
}

export const digest = (...parts: (Buffer | string)[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
export const asJson = (value: unknown) => JSON.stringify(value);

/** "3", "03", and "3/12" as they are kept in tags. Something else, like "A1", is given back as it is. */
export function splitNumber(value: string | undefined): [string | null, string | null] {
  if (!value?.trim()) return [null, null];
  const found = /^\s*(\d{1,6})?\s*(?:\/\s*(\d{1,6})\s*)?$/.exec(value);
  if (!found) return [value.trim(), null];
  return [found[1] ? String(Number(found[1])) : null, found[2] ? String(Number(found[2])) : null];
}

/** The values a file has once the change is made. */
export function merged(values: Values, set: Values): Values {
  const out: Values = { ...values };
  for (const field of FIELDS) {
    const value = set[field];
    if (value === undefined) continue;
    if (value.length) out[field] = value;
    else delete out[field];
  }
  return out;
}

/** MusicBrainz's stand-in for compilations, which is nobody's name on a track. */
const VARIOUS = '89ad4ac3-39f7-470e-9499-db0f1b0f5e36';

/** What the library knows about a file. A file on none of the album's tracks only gets what is true of the whole album. */
export interface Known {
  album: Pick<MusicAlbum, 'title' | 'mbid' | 'releaseDate' | 'releaseMbid'>;
  artist: Pick<MusicArtist, 'name' | 'mbid'>;
  tracks: Pick<MusicTrack, 'medium' | 'position'>[];
  track: Pick<MusicTrack, 'medium' | 'position' | 'title' | 'recordingMbid'> | null;
}

/** The change that makes a file say what the library knows, leaving what it says better itself. */
export function editFor({ values, yearOnly }: Pick<Layout, 'values' | 'yearOnly'>, { album, artist, tracks, track }: Known): Values {
  const set: Values = {};
  const want = (field: Field, given: string | number | null) => {
    const value = String(given ?? '').trim();
    if (!value) return;
    const now = values[field];
    if (now?.length !== 1 || now[0] !== value) set[field] = [value];
  };
  want('album', album.title);
  want('releaseGroupMbid', album.mbid);
  // An album by several artists has one in the library, and the file may name them all.
  const artistIds = values.albumArtistMbid ?? [];
  if (!(artistIds.length > 1 && artistIds.includes(artist.mbid))) {
    want('albumArtist', artist.name);
    want('albumArtistMbid', artist.mbid);
  }
  const date = album.releaseDate;
  const dated = values.date?.[0] ?? '';
  // A file can know the day where MusicBrainz only has the year.
  if (date && !(dated.startsWith(date) || (yearOnly && dated.slice(0, 4) === date.slice(0, 4)))) want('date', yearOnly ? date.slice(0, 4) : date);
  // The library does not know who is on each track, so a name in the file, like "NOFX feat. someone", is the better one.
  if (!values.artist?.length && artist.mbid !== VARIOUS) {
    want('artist', artist.name);
    if (!values.artistMbid?.length) want('artistMbid', artist.mbid);
  }
  if (!track) return set;
  want('title', track.title);
  want('track', track.position);
  want('trackTotal', tracks.filter((t) => t.medium === track.medium).length);
  const discs = new Set(tracks.map((t) => t.medium)).size;
  // "Disc 1 of 1" is not worth writing a file for.
  if (discs > 1 || values.disc?.length) want('disc', track.medium);
  if (discs > 1 || values.discTotal?.length) want('discTotal', discs);
  want('recordingMbid', track.recordingMbid);
  want('releaseMbid', album.releaseMbid);
  if (set.releaseMbid && values.releaseTrackMbid?.length) set.releaseTrackMbid = [];
  return set;
}

/** The size of a JPEG or PNG, which FLAC keeps beside it. Zeros mean unknown. */
export function imageSize(image: Buffer): { width: number; height: number } {
  if (image.length >= 24 && image.readUInt32BE(0) === 0x89504e47) return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  for (let at = 2; at + 9 < image.length && image[at] === 0xff; ) {
    const marker = image[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: image.readUInt16BE(at + 5), width: image.readUInt16BE(at + 7) };
    at += 2 + image.readUInt16BE(at + 2);
  }
  return { width: 0, height: 0 };
}

/** What a picture really is, whatever its name says. Null for kinds that players cannot be trusted to show. */
export function imageType(image: Buffer): Cover['mime'] | null {
  if (image.length > 24 && image.readUInt32BE(0) === 0x89504e47) return 'image/png';
  return image.length > 24 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff ? 'image/jpeg' : null;
}
