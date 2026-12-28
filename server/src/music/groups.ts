import path from 'node:path';
import { type FileTags, discOfFolder } from './tags.js';
import { key, mostCommon } from './text.js';

export interface TaggedFile {
  path: string;
  tags: FileTags;
}

/** What a set of files says about the album it is. */
export interface AlbumHint {
  artist: string | null;
  album: string | null;
  year: number | null;
  /** Null unless the files say it, or are numbered without gaps. */
  trackCount: number | null;
  releaseGroupMbid: string | null;
  releaseMbid: string | null;
}

/** "Album [Disc 2]" and "Album CD1" are one album. */
const DISC_SUFFIX = /[\s,-]*[([]?\s*\b(?:cd|disc|disk)\s*\d{1,2}\s*[)\]]?\s*$/i;
const albumName = (tags: FileTags) => (tags.album ? tags.album.replace(DISC_SUFFIX, '').trim() || tags.album : null);

/** The album's folder: the parent when this one is a single disc of it. */
export function albumFolder(file: string): string {
  const folder = path.dirname(file);
  return discOfFolder(path.basename(folder)) === null ? folder : path.dirname(folder);
}

/** Files that belong together as albums: by folder, then by what their tags say. */
export function groupAlbums<T extends TaggedFile>(files: T[]): T[][] {
  const folders = new Map<string, T[]>();
  for (const file of files) append(folders, albumFolder(file.path), file);
  return [...folders.values()].flatMap((inFolder) => {
    const groups = new Map<string, T[]>();
    const byName = new Map<string, string>();
    for (const file of inFolder) {
      const group = file.tags.releaseGroupMbid;
      if (!group) continue;
      append(groups, group, file);
      const name = key(albumName(file.tags));
      if (name && !byName.has(name)) byName.set(name, group);
    }
    const nameless: T[] = [];
    for (const file of inFolder) {
      if (file.tags.releaseGroupMbid) continue;
      const name = key(albumName(file.tags));
      if (name) append(groups, byName.get(name) ?? `name:${name}`, file);
      else nameless.push(file);
    }
    // A stray file without tags belongs to the folder's album, when there is just one.
    if (nameless.length) append(groups, groups.size === 1 ? [...groups.keys()][0]! : '', ...nameless);
    return [...groups.values()];
  });
}

function append<K, V>(map: Map<K, V[]>, at: K, ...values: V[]) {
  const list = map.get(at);
  if (list) list.push(...values);
  else map.set(at, values);
}

/** What a group's tags say, and its folder names where the tags say nothing. `root` is the folder it was found in. */
export function hintFor(files: TaggedFile[], root: string): AlbumHint {
  const tags = files.map((file) => file.tags);
  const folders = path.relative(root, albumFolder(files[0]!.path)).split(path.sep).filter((s) => s && s !== '..');
  const named = fromFolders(folders);
  const releaseMbid = mostCommon(tags.map((t) => t.releaseMbid));
  return {
    artist: artistOf(tags) ?? named.artist,
    album: mostCommon(tags.map(albumName))?.value ?? named.album,
    year: mostCommon(tags.map((t) => t.year))?.value ?? named.year,
    trackCount: trackCount(tags),
    releaseGroupMbid: mostCommon(tags.map((t) => t.releaseGroupMbid))?.value ?? null,
    // One stray file from another edition says nothing about the rest.
    releaseMbid: releaseMbid && releaseMbid.count * 2 > files.length ? releaseMbid.value : null,
  };
}

function artistOf(tags: FileTags[]): string | null {
  const albumArtist = mostCommon(tags.map((t) => t.albumArtist));
  if (albumArtist) return albumArtist.value;
  const artist = mostCommon(tags.map((t) => t.artist?.replace(/\s+(feat|ft|featuring)\.?\s.*$/i, '')));
  if (!artist) return null;
  const known = tags.filter((t) => t.artist).length;
  return artist.count * 2 > known && !tags.some((t) => t.compilation) ? artist.value : 'Various Artists';
}

function trackCount(tags: FileTags[]): number | null {
  const discs = new Map<number, number | null>();
  for (const t of tags) if (!discs.get(t.disc ?? 1)) discs.set(t.disc ?? 1, t.trackTotal);
  const totals = [...discs.values()];
  const discTotal = Math.max(1, ...tags.map((t) => t.discTotal ?? 0));
  if (discs.size === discTotal && totals.every((n) => n !== null)) return totals.reduce((sum: number, n) => sum + n!, 0);
  // Numbered 1 to n without a gap: probably all of it.
  if (discs.size === 1 && new Set(tags.map((t) => t.track)).size === tags.length && Math.max(...tags.map((t) => t.track ?? Infinity)) === tags.length) {
    return tags.length;
  }
  return null;
}

/** "Artist/Album (1994)", "Artist/1994 - Album [FLAC]", or "Artist - Album (1994)". */
function fromFolders(folders: string[]): { artist: string | null; album: string | null; year: number | null } {
  const last = folders.at(-1)?.replace(/_/g, ' ');
  if (!last) return { artist: null, album: null, year: null };
  const year = Number(/[([]((?:19|20)\d{2})[)\]]/.exec(last)?.[1] ?? /^((?:19|20)\d{2})\s*-\s/.exec(last)?.[1] ?? 0) || null;
  const bare = last
    .replace(/^(?:19|20)\d{2}\s*-\s*/, '')
    .replace(/\s*(\[[^\]]*\]|\{[^}]*\}|\((?:19|20)\d{2}\))/g, '')
    .trim();
  if (folders.length >= 2) return { artist: folders.at(-2)!.replace(/_/g, ' '), album: bare || last, year };
  const split = /^(.+?) - (.+)$/.exec(bare);
  return split ? { artist: split[1]!, album: split[2]!, year } : { artist: null, album: null, year };
}
