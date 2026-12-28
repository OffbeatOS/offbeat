import { normalize, releaseType, yearOf } from '../catalog/releases.js';
import { normalizeName } from '../discovery/engine.js';
import type { MbReleaseGroup } from '../integrations/musicbrainz/client.js';

export interface AlbumHint {
  artist: string;
  album: string;
  year?: number | null;
  trackCount?: number | null;
}

/** An album title without what tags and folders add to it: "(Deluxe Edition)", "[2011 Remaster]", "Disc 2". */
export function plainTitle(title: string): string {
  const plain = title
    .replace(/\s*[([].*?[)\]]/g, ' ')
    .replace(/[\s,-]+(cd|dis[ck])\s*\d+\s*$/i, '')
    .replace(/\s+-\s+[^-]*\b(remaster(ed)?|deluxe|expanded|anniversary|edition)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || title.trim();
}

/** Names reduced to letters and digits, or as they are when they have none ("!!!"). */
const key = (text: string) => normalize(normalizeName(text)) || text.trim().toLowerCase();

/** 1 for the same name, otherwise how many words two names share, always below 0.9. */
function similarity(a: string, b: string): number {
  if (key(a) === key(b)) return 1;
  const words = (text: string) => new Set(normalizeName(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const [left, right] = [words(a), words(b)];
  const shared = [...left].filter((w) => right.has(w)).length;
  return shared ? (0.9 * 2 * shared) / (left.size + right.size) : 0;
}

/**
 * How well a release group fits what tags say, 0 to 100: mostly artist and
 * title, then the year (a reissue's year is common in tags, so a wrong one
 * costs little) and a slight preference for albums. 0 when either name is
 * something else.
 */
export function matchScore(hint: AlbumHint, group: MbReleaseGroup): number {
  const credits = group['artist-credit'] ?? [];
  const names = [...credits.flatMap((c) => [c.name, c.artist.name]), credits.map((c) => c.name + (c.joinphrase ?? '')).join('')];
  const artist = Math.max(0, ...names.map((name) => similarity(hint.artist, name)));
  const title = Math.max(similarity(hint.album, group.title), 0.95 * similarity(plainTitle(hint.album), plainTitle(group.title)));
  if (artist < 0.5 || title < 0.5) return 0;

  const year = yearOf(group['first-release-date']);
  const gap = hint.year && year ? Math.abs(hint.year - year) : null;
  const dated = gap === null ? 0.6 : gap === 0 ? 1 : gap === 1 ? 0.7 : 0.3;
  const type = releaseType(group['primary-type'], group['secondary-types']);
  const kind = type === 'Album' ? 1 : type === 'EP' ? 0.8 : type === 'Compilation' ? 0.6 : 0.2;
  return Math.round(45 * artist + 40 * title + 10 * dated + 5 * kind);
}
