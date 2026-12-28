import type { ReleaseQuality, ReleaseScore } from '@offbeat/shared';

/** The album being looked for, from MusicBrainz. Unknown details are null, and never count against a release. */
export interface AlbumTarget {
  artist: string;
  /** Other names the artist goes by. */
  aliases: string[];
  title: string;
  year: number | null;
  trackCount: number | null;
  durationMs: number | null;
}

export interface Candidate {
  title: string;
  sizeBytes: number | null;
  protocol: 'usenet' | 'torrent';
  seeders: number | null;
}

export interface Verdict {
  accepted: boolean;
  confidence: number;
  quality: ReleaseQuality;
  reasons: string[];
}

const MAX_QUERIES = 5;
const VARIOUS = /^various artists?$/i;

const LETTERS: Record<string, string> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };

/** Lower case, without accents on Latin letters. Other scripts keep their marks, which change the letter. */
export function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[øæœßđðłþı]/g, (c) => LETTERS[c]!)
    .replace(/['\u2019\u2018`\u00b4]/g, '');
}

const SAME: Record<string, string> = { vol: 'volume', pt: 'part', feat: 'ft', featuring: 'ft' };
/** Words release names add or drop freely. */
const OPTIONAL = new Set(['and', 'the', 'a', 'an']);

function words(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => SAME[w] ?? w);
}

/** Words that must match. A name made only of optional words ("The The") keeps them all. */
function keyWords(text: string): string[] {
  const all = words(text);
  const kept = all.filter((w) => !OPTIONAL.has(w));
  return kept.length ? kept : all;
}

/** The title as people name downloads: in full, without parentheses, and without a subtitle. */
function titleVariants(title: string): string[] {
  const plain = title.replace(/\s*[([].*?[)\]]/g, '').trim();
  const beforeColon = plain.split(/:\s| - /)[0]!.trim();
  const out = [title, plain];
  // One leading word alone ("Live: ...") says too little.
  if (keyWords(beforeColon).length >= 2) out.push(beforeColon);
  return out.filter((t, i) => keyWords(t).length > 0 && out.findIndex((o) => fold(o) === fold(t)) === i);
}

/**
 * Words every release of this album has in its name, for finding the few albums a post could be
 * without judging it against all of them. None when the title has no letters or numbers.
 */
export function tellingWords(target: AlbumTarget): string[] {
  const shortest = titleVariants(target.title).at(-1);
  return shortest ? keyWords(shortest) : [];
}

/** The words of a release's name, as `tellingWords` writes them. */
export const nameWords = (title: string): Set<string> => new Set(words(title));

/** Whether two names say the same, whatever their punctuation. */
export const nameKey = (title: string): string => words(title).join(' ');

const isSelfTitled = (target: AlbumTarget) => keyWords(target.artist).join(' ') === keyWords(target.title).join(' ');

/** What to search for, most likely first. Several spellings, since indexers match words literally. */
export function searchQueries(target: AlbumTarget): string[] {
  const clean = (text: string) => fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const artist = VARIOUS.test(target.artist) ? '' : target.artist;
  const queries: string[] = [];
  if (isSelfTitled(target)) queries.push(clean(`${artist} ${target.year ?? ''}`));
  for (const title of titleVariants(target.title)) queries.push(clean(`${artist} ${title}`));
  // Some indexers only match accents and punctuation as written.
  queries.push(`${artist} ${target.title}`.trim().toLowerCase());
  for (const alias of target.aliases) queries.push(clean(`${alias} ${target.title}`));
  return [...new Set(queries.filter((q) => q.length > 1))].slice(0, MAX_QUERIES);
}

const EDITION = new Set(
  ('deluxe edition expanded remaster remastered remasters anniversary bonus reissue special limited version complete super collectors ' +
    'japanese japan uk us eu import tracks track disc disk discs cd cds lp ep album original explicit clean mono stereo master repack proper ' +
    'retail advance promo digipak box set ft with year 2cd 3cd 4cd 2lp 3lp digital').split(' '),
);
const FORMAT = new Set(
  ('flac mp3 aac alac ogg opus m4a wav dsd dsf ape lossless lossy web webrip webdl dl vinyl cdrip rip cassette tape bit 16bit 24bit 16 24 32 ' +
    'khz hz 44 48 88 96 176 192 44100 48000 96000 1khz 2khz kbps cbr vbr v0 v2 320 320kbps 256 256kbps 128 128kbps 192kbps 320k 44khz 48khz 96khz 192khz ' +
    'log cue logcue 100 hi res hires hdtracks qobuz tidal deezer itunes bandcamp sacd scans covers art nzb rar par2 yenc').split(' '),
);
/** Not this album at all, unless the album's own title says so. */
const OTHER_KIND: [RegExp, string][] = [
  [/^(karaoke|tribute|tributes)$/, 'A karaoke or tribute recording'],
  [/^(discography|discografia|anthology|collection)$/, 'A collection, not this album on its own'],
  [/^(remix|remixes|remixed)$/, 'A remix release'],
  [/^(live|unplugged|bootleg)$/, 'A live recording'],
  [/^(instrumental|instrumentals|acapella|demos|demo)$/, 'An alternate version'],
  [/^(single|cds|cdm)$/, 'A single'],
];
const NOT_AUDIO = /\b(x26[45]|h ?26[45]|1080[pi]|2160p|720p|bluray|blu ray|dvdrip|dvd[59r]?|hdtv|epub|pdf|mobi|audiobook|m4b)\b/;

export function qualityOf(title: string): ReleaseQuality {
  const text = ` ${fold(title).replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  if (/ (flac|alac|lossless|wav|ape|dsd|dsf) /.test(text)) {
    return / (24 ?bit|24 (44|48|88|96|176|192)|hi ?res|dsd|dsf|sacd|(88|96|176|192) ?khz) /.test(text) ? 'lossless-hires' : 'lossless';
  }
  if (/ 320( ?kbps|k)? /.test(text)) return 'mp3-320';
  if (/ v0 /.test(text)) return 'mp3-v0';
  if (/ (mp3|aac|ogg|opus|m4a|v2|(128|192|256)( ?kbps)?) /.test(text)) return 'lossy';
  return 'unknown';
}

/** Where `needle` occurs whole in `hay`, or -1. */
function indexOfRun(hay: string[], needle: string[]): number {
  if (!needle.length) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((w, j) => hay[i + j] === w)) return i;
  }
  return -1;
}

/** `hay` with one whole occurrence of `needle` taken out, or null when there is none. */
function without(hay: string[], needle: string[]): string[] | null {
  const at = indexOfRun(hay, needle);
  return at === -1 ? null : [...hay.slice(0, at), ...hay.slice(at + needle.length)];
}

/** Drops a scene group ("...-2001-GRP") so its name is not read as part of the title. */
function withoutGroup(title: string): string {
  if (/\s/.test(title.trim())) return title.replace(/(-(?:19|20)\d\d)-[A-Za-z0-9_]+$/, '$1');
  return title.replace(/-[A-Za-z0-9_]+$/, '');
}

/** A label's number for a release, like WARPCD101. */
const CATALOG_NUMBER = /^[a-z]{2,}\d{3,}[a-z]?$/;
const BRACKETS = /\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/g;

/**
 * The name without the notes around it: genres before the artist, and what follows the title in
 * brackets, like who made it. Only for a name that has the album's year, since that tells it from
 * another album with a longer title.
 */
function withoutNotes(title: string, target: AlbumTarget): string {
  if (target.year === null || !words(title).includes(String(target.year))) return title;
  const names = titleVariants(target.title).map(keyWords);
  return title.replace(BRACKETS, (group, at: number) => {
    const before = title.slice(0, at);
    const isFirst = !words(before.replace(BRACKETS, ' ')).length;
    const isAfterTitle = names.some((name) => indexOfRun(words(before).filter((w) => !OPTIONAL.has(w)), name) !== -1);
    return isFirst || isAfterTitle ? ' ' : group;
  });
}

/** Kilobits per second that size implies, or null when the length is unknown. */
function impliedBitrate(target: AlbumTarget, sizeBytes: number | null): number | null {
  if (!sizeBytes || !target.durationMs) return null;
  return (sizeBytes * 8) / target.durationMs;
}

/**
 * Whether a release is the album, how sure that is, and why. The name must
 * hold the artist and the title as whole phrases, and whatever is left over
 * must be explained (year, edition, format): "Blue Lines" is not "Blue".
 * Missing MusicBrainz details never reject anything.
 */
export function judge(target: AlbumTarget, candidate: Candidate): Verdict {
  const quality = qualityOf(candidate.title);
  const reject = (reason: string, confidence = 0): Verdict => ({ accepted: false, confidence, quality, reasons: [reason] });

  const folded = fold(candidate.title).replace(/[^\p{L}\p{N}]+/gu, ' ');
  if (NOT_AUDIO.test(folded)) return reject('Not a music release');

  const name = words(withoutGroup(candidate.title));
  const solid = name.filter((w) => !OPTIONAL.has(w));
  const targetWords = new Set([...words(target.title), ...words(target.artist)]);

  // The artist, under any of their names.
  let rest: string[] | null = null;
  let usedAlias = false;
  if (VARIOUS.test(target.artist)) {
    rest = solid.filter((w) => w !== 'va' && w !== 'various' && w !== 'artists');
  } else {
    for (const [i, artist] of [target.artist, ...target.aliases].entries()) {
      const key = keyWords(artist);
      rest = without(solid, key) ?? without(name, key);
      if (rest) {
        usedAlias = i > 0;
        break;
      }
    }
  }
  if (!rest) return reject('A different artist');

  // The title, in full or as people shorten it.
  let left: string[] | null = null;
  let shortened = false;
  for (const [i, title] of titleVariants(target.title).entries()) {
    left = without(rest, keyWords(title));
    if (left) {
      shortened = i > 0;
      break;
    }
  }
  const years = (left ?? rest).filter((w) => /^(19[4-9]\d|20[0-4]\d)$/.test(w)).map(Number);
  if (!left && isSelfTitled(target)) {
    // "Artist (1995) FLAC": the name once, and nothing that could be another title.
    const unexplained = rest.filter((w) => !EDITION.has(w) && !FORMAT.has(w) && !/^\d{4}$/.test(w));
    if (!unexplained.length && target.year !== null && years.includes(target.year)) left = rest;
  }
  if (!left) return reject('A different album');

  for (const [pattern, reason] of OTHER_KIND) {
    if (left.some((w) => pattern.test(w) && !targetWords.has(w))) return reject(reason, 30);
  }

  const discs = new Set([...folded.matchAll(/\b(?:cd|disc|disk) ?([1-9])\b/g)].map((m) => m[1]));
  if (discs.size === 1 && !/\b(cd|disc|disk)\b/.test(fold(target.title))) return reject('Only one disc of the album', 50);

  const reasons: string[] = [];
  let confidence = 90;
  if (usedAlias) reasons.push('Listed under another name for the artist');
  if (shortened) {
    confidence -= 8;
    reasons.push('Shortened title');
  }

  const named = new Set(words(withoutNotes(withoutGroup(candidate.title), target)));
  const extra = left.filter((w) => named.has(w) && !CATALOG_NUMBER.test(w) && !EDITION.has(w) && !FORMAT.has(w) && !targetWords.has(w) && !/^(19[4-9]\d|20[0-4]\d)$/.test(w));
  if (extra.length) {
    // A short title inside a longer name is usually another album.
    const perWord = Math.max(6, 36 / keyWords(target.title).length);
    confidence -= Math.min(70, perWord * extra.length);
    reasons.push(`Extra words in the name: ${extra.slice(0, 4).join(' ')}`);
  }

  if (target.year !== null && years.length) {
    const gap = Math.min(...years.map((y) => Math.abs(y - target.year!)));
    if (gap === 0) confidence += 10;
    else if (gap > 1) {
      // Reissues carry their own year, so this is a doubt and not a rejection.
      confidence -= 10;
      reasons.push(`Dated ${years[0]}, the album is from ${target.year}`);
    }
  }

  const bitrate = impliedBitrate(target, candidate.sizeBytes);
  if (bitrate !== null) {
    const floor = quality.startsWith('lossless') ? 250 : 60;
    if (bitrate < floor) return reject('Too small to be the whole album', Math.min(confidence, 40));
    if (bitrate > 12_000) {
      confidence -= 25;
      reasons.push('Much larger than this album should be');
    }
  }

  confidence = Math.round(Math.max(0, Math.min(100, confidence)));
  if (confidence < 60) return { accepted: false, confidence, quality, reasons };
  if (candidate.protocol === 'torrent' && candidate.seeders === 0) {
    return { accepted: false, confidence, quality, reasons: ['No one is sharing it (0 seeders)', ...reasons] };
  }
  return { accepted: true, confidence, quality, reasons };
}

const QUALITY_RANK: Record<ReleaseQuality, number> = {
  lossless: 5,
  'lossless-hires': 4,
  'mp3-320': 3,
  'mp3-v0': 2,
  lossy: 1,
  unknown: 0,
};

/** Best first: accepted, then clearly the album, then sound quality, then its score, then how sure and how available. */
export function byPreference<T extends Verdict & { seeders: number | null; score?: ReleaseScore }>(a: T, b: T): number {
  const sure = (v: Verdict) => Number(v.confidence >= 80);
  const refused = (r: T) => Number(!!r.score?.refused);
  return (
    Number(b.accepted) - Number(a.accepted) ||
    sure(b) - sure(a) ||
    refused(a) - refused(b) ||
    (a.accepted ? QUALITY_RANK[b.quality] - QUALITY_RANK[a.quality] : 0) ||
    (b.score?.total ?? 0) - (a.score?.total ?? 0) ||
    b.confidence - a.confidence ||
    (b.seeders ?? 0) - (a.seeders ?? 0)
  );
}
