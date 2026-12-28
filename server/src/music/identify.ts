import { SHOWN_TYPES, normalize, releaseType, yearOf } from '../catalog/releases.js';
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

/** What only says which edition it is, and so never makes it another album. */
const EDITION_NOTE =
  /\b(edition|deluxe|remaster(ed)?|re-?issue|expanded|anniversary|bonus|explicit|clean|cd|dis[ck]|digital|vinyl|flac|mp3|web|mono|stereo|\d{4})\b/i;
/** What makes it a different recording, whatever else the note says ("Live Deluxe Edition"). */
const OTHER_ALBUM = /\b(live|demos?|remix(es|ed)?|instrumentals?|acoustic|karaoke|tribute|unplugged|sessions?|commentary|b-sides?)\b/i;

/** The title without notes about its edition, keeping any that could mean another album ("(Live)", "(Vol. 2)"). */
const withoutEdition = (title: string) =>
  plainTitle(title.replace(/[([](.*?)[)\]]/g, (note, text: string) => (EDITION_NOTE.test(text) && !OTHER_ALBUM.test(text) ? ' ' : note.replace(/[()[\]]/g, ' '))));

export interface Match {
  score: number;
  /** Artist and title are the ones asked for, apart from edition notes. */
  named: boolean;
  /** Released in the year asked for. */
  sameYear: boolean;
  /** An album, EP, or compilation rather than a single, live album, and so on. */
  usual: boolean;
}

/** From this score a match is taken without asking, so only one that is really sure may reach it. */
export const SURE_SCORE = 80;

/**
 * How well a release group fits what tags say, 0 to 100: mostly artist and
 * title, then the year (a reissue's year is common in tags, so a wrong one
 * costs little) and a slight preference for albums. Null when either name is
 * something else. Names that are only similar stay below SURE_SCORE.
 */
export function matchGroup(hint: AlbumHint, group: MbReleaseGroup): Match | null {
  const credits = group['artist-credit'] ?? [];
  const names = [...credits.flatMap((c) => [c.name, c.artist.name]), credits.map((c) => c.name + (c.joinphrase ?? '')).join('')];
  const artist = Math.max(0, ...names.map((name) => similarity(hint.artist, name)));
  const sameTitle = key(hint.album) === key(group.title);
  const sameAlbum = sameTitle || key(withoutEdition(hint.album)) === key(withoutEdition(group.title));
  const title = sameTitle ? 1 : Math.max(sameAlbum ? 0.95 : 0, similarity(hint.album, group.title), 0.9 * similarity(plainTitle(hint.album), plainTitle(group.title)));
  if (artist < 0.5 || title < 0.5) return null;

  const year = yearOf(group['first-release-date']);
  const gap = hint.year && year ? Math.abs(hint.year - year) : null;
  const dated = gap === null ? 0.6 : gap === 0 ? 1 : gap === 1 ? 0.7 : 0.3;
  const type = releaseType(group['primary-type'], group['secondary-types']);
  const kind = type === 'Album' ? 1 : type === 'EP' ? 0.8 : type === 'Compilation' ? 0.6 : 0.2;
  const named = artist === 1 && sameAlbum;
  const score = Math.round(45 * artist + 40 * title + 10 * dated + 5 * kind);
  return { score: named ? score : Math.min(score, SURE_SCORE - 1), named, sameYear: gap === 0, usual: SHOWN_TYPES.has(type) };
}
