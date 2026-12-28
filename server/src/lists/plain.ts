import { MBID } from '../catalog/releases.js';
import type { Entry } from './sources.js';

/** Most entries read from one list. */
export const MAX_ENTRIES = 1000;
const MAX_NAME = 300;
/** Addresses of pages on MusicBrainz and ListenBrainz say what kind of id they hold. */
const PAGE = /\/(artist|release-group|release|album)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i;

/**
 * A list as people write it: one artist, one "Artist - Album", one
 * MusicBrainz id, or one MusicBrainz address on a line. JSON arrays of those,
 * or of objects with such fields, work too.
 */
export function parsePlain(text: string, items: 'artists' | 'albums'): Entry[] {
  const kind = items === 'artists' ? 'artist' : 'album';
  const plain = text.replace(/^\uFEFF/, '').trim();
  const found = plain.startsWith('[') || plain.startsWith('{') ? fromJson(plain, kind) : null;
  const entries = found ?? plain.split(/\r?\n/).filter((line) => !/^\s*(#|$)/.test(line)).map((line) => fromLine(line, kind));
  return entries.filter((entry) => entry !== null).slice(0, MAX_ENTRIES);
}

function fromLine(line: string, kind: Entry['kind']): Entry | null {
  const text = line.trim().slice(0, MAX_NAME);
  if (!text) return null;
  const page = PAGE.exec(text);
  if (page) return byId(page[2]!, page[1]!.toLowerCase());
  if (MBID.test(text)) return byId(text, kind);
  if (kind === 'artist') return { kind, mbid: null, name: text, artistName: null };
  const [artist, ...rest] = text.split(/\t|\s+[-\u2013]\s+/);
  return { kind, mbid: null, name: rest.join(' - ').trim() || text, artistName: rest.length ? artist!.trim() : null };
}

function byId(id: string, what: string): Entry {
  const mbid = id.toLowerCase();
  if (what === 'artist') return { kind: 'artist', mbid, name: '', artistName: null };
  if (what === 'release') return { kind: 'album', mbid: null, releaseMbid: mbid, name: '', artistName: null };
  return { kind: 'album', mbid, name: '', artistName: null };
}

/** Null when it is not JSON after all. */
function fromJson(text: string, kind: Entry['kind']): (Entry | null)[] | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(json) ? json : Object.values(json as object).find(Array.isArray);
  return (list ?? []).map((item: unknown) => {
    if (typeof item === 'string') return fromLine(item, kind);
    if (!item || typeof item !== 'object') return null;
    // Exports write the same field in many ways: MusicBrainzId, musicbrainz_id, mbid.
    const fields = new Map(Object.entries(item).map(([name, value]) => [name.toLowerCase().replace(/[^a-z]/g, ''), value as unknown]));
    const get = (...names: string[]) => names.map((name) => fields.get(name)).find((value) => typeof value === 'string' && value.trim()) as string | undefined;
    const mbid = get('mbid', 'musicbrainzid', ...(kind === 'artist' ? ['artistmbid'] : ['releasegroupmbid', 'albummbid']));
    if (mbid && MBID.test(mbid.trim())) return byId(mbid.trim(), kind);
    const artist = get('artist', 'artistname', ...(kind === 'artist' ? ['name'] : []));
    if (kind === 'artist') return artist ? fromLine(artist, kind) : null;
    const album = get('album', 'albumtitle', 'albumname', 'title', 'name');
    return album ? { kind, mbid: null, name: album.trim().slice(0, MAX_NAME), artistName: artist?.trim().slice(0, MAX_NAME) ?? null } : null;
  });
}
