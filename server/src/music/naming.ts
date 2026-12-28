import { QUALITY_NAMES } from './quality.js';
import type { ReleaseQuality } from '@offbeat/shared';
import path from 'node:path';
import type { MusicAlbum, MusicArtist, MusicTrack } from './contracts.js';
import type { FileFacts } from './tags.js';

export interface NameParts {
  artist: string;
  album: string;
  year: number | null;
  /** Null on an album with one disc, so names stay short. */
  disc: number | null;
  track: number | null;
  title: string;
  quality: ReleaseQuality;
}

/** What goes into the name of a file on an album. A file on none of its tracks is named by what it says itself. */
export function nameParts(from: {
  artist: Pick<MusicArtist, 'name'>;
  album: Pick<MusicAlbum, 'title' | 'releaseDate'>;
  tracks: MusicTrack[];
  track: MusicTrack | null;
  facts: FileFacts;
  quality: ReleaseQuality;
  file: string;
}): NameParts {
  const { track, facts } = from;
  const discs = new Set(from.tracks.map((t) => t.medium)).size > 1;
  return {
    artist: from.artist.name,
    album: from.album.title,
    year: Number(/^\d{4}/.exec(from.album.releaseDate ?? '')?.[0] ?? 0) || null,
    disc: discs ? (track?.medium ?? facts.disc) : null,
    track: track?.position ?? facts.track,
    title: track?.title ?? facts.title ?? path.parse(from.file).name,
    quality: from.quality,
  };
}

const TOKEN = /\{([a-z]+)(?::(0+))?\}/g;
const TOKENS = new Set(['artist', 'album', 'year', 'disc', 'track', 'title', 'quality']);
const NUMBERS = new Set(['track', 'disc']);
/** Names Windows keeps for devices, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\.|$)/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/** Disks allow 255 bytes per name; this leaves room for a suffix and an extension. */
const MAX_NAME_BYTES = 180;
/** Windows and many network shares stop at 260 characters, root folder included. */
const MAX_PATH_CHARS = 200;

/** What is wrong with a naming template, in plain words, or null when it is fine. */
export function templateProblem(template: string): string | null {
  if (template.includes('\\')) return 'Use / between folders, not \\';
  const segments = template.split('/');
  if (segments.some((s) => s.trim() === '')) return 'Folder names cannot be empty: remove the extra /';
  if (segments.some((s) => /^\s*\.+\s*$/.test(s))) return 'Folder names cannot be only dots';
  const used = new Set<string>();
  for (const [whole, name, zeros] of template.matchAll(TOKEN)) {
    if (!TOKENS.has(name!)) return `${whole} is not something Offbeat knows. Use {artist}, {album}, {year}, {disc}, {track}, {title}, or {quality}.`;
    if (zeros && !NUMBERS.has(name!)) return `${whole}: only {track} and {disc} can be padded with zeros`;
    if (zeros && zeros.length > 4) return `${whole}: use at most 4 zeros`;
    used.add(name!);
  }
  const literal = template.replace(TOKEN, '');
  const bad = /[{}<>:"|?*]/.exec(literal)?.[0] ?? (literal.search(CONTROL) !== -1 ? 'A control character' : null);
  if (bad) return `${bad} cannot be used in file names`;
  if (!used.has('artist') || !used.has('album')) return 'Include {artist} and {album}, so albums stay apart';
  const file = segments.at(-1)!;
  if (!file.includes('{track') && !file.includes('{title}')) return 'The file name (after the last /) needs {track} or {title}, so tracks stay apart';
  return null;
}

/**
 * The folders and file name for a track, from the template: one entry per
 * folder and the file last, each safe on Linux and Windows. Tag text can never
 * add a folder or climb out of one.
 */
export function renderName(template: string, parts: NameParts, extension: string): string[] {
  const segments = template.split('/').map((segment) => fill(segment, parts));
  // Without {disc}, two discs would both have a track 1.
  if (parts.disc !== null && !template.includes('{disc')) segments.push(`${parts.disc}-${segments.pop()!}`);
  const ext = extension.toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const safe = segments.map((segment) => safeName(segment));
  while (safe.join('/').length + ext.length > MAX_PATH_CHARS) {
    const longest = safe.reduce((best, s, i) => (s.length > safe[best]!.length ? i : best), 0);
    const now = [...safe[longest]!];
    if (now.length <= 8) break;
    safe[longest] = safeName(now.slice(0, Math.max(8, now.length - 10)).join(''));
  }
  return [...safe.slice(0, -1), safe.at(-1)! + ext];
}

function fill(segment: string, parts: NameParts): string {
  const filled = segment.replace(TOKEN, (_, name: string, zeros: string | undefined) => {
    switch (name) {
      case 'year':
        return parts.year === null ? '' : String(parts.year);
      case 'disc':
      case 'track': {
        const n = parts[name];
        return n === null ? '' : String(n).padStart(zeros?.length ?? 1, '0');
      }
      case 'quality':
        return QUALITY_NAMES[parts.quality];
      case 'artist':
      case 'album':
      case 'title':
        return parts[name].replace(/[\\/]/g, '-');
      default:
        return '';
    }
  });
  // An unknown year or number leaves "Album ()" or " - Title" behind.
  return filled.replace(/\s*(\(\s*\)|\[\s*\])/g, '').replace(/^[\s-]+(?=\S)/, '');
}

/** One file or folder name, without anything Windows, Linux, or a network share would refuse or hide. */
export function safeName(name: string): string {
  let out = name
    .normalize('NFC')
    .replace(CONTROL, '')
    .replace(/:\s/g, ' - ')
    .replace(/[:|\\/]/g, '-')
    .replace(/"/g, "'")
    .replace(/[<>?*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '');
  out = cut(out, MAX_NAME_BYTES).replace(/[.\s]+$/, '');
  if (!out) return '_';
  return RESERVED.test(out) ? `_${out}` : out;
}

/** At most `bytes` of UTF-8, never splitting a character. */
function cut(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  let out = '';
  let size = 0;
  for (const char of text) {
    size += Buffer.byteLength(char);
    if (size > bytes) break;
    out += char;
  }
  return out;
}

export const namingExample = (template: string): string =>
  renderName(template, { artist: 'NOFX', album: 'Punk in Drublic', year: 1994, disc: null, track: 1, title: 'Linoleum', quality: 'lossless' }, '.flac').join('/');
