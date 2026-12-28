const LETTERS: Record<string, string> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };
const SAME: Record<string, string> = { '&': 'and', pt: 'part', vol: 'volume', featuring: 'feat', ft: 'feat' };

/** A name as lower case words without accents or punctuation, for comparing what tags, folders, and MusicBrainz say. */
export function key(text: string | null | undefined): string {
  if (!text) return '';
  const words = text
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[øæœßđðłþı]/g, (c) => LETTERS[c]!)
    .replace(/['\u2019\u2018`\u00b4]/g, '')
    .replace(/&/g, ' & ')
    .split(/[^\p{L}\p{N}\p{M}&]+/u)
    .filter(Boolean)
    .map((word) => SAME[word] ?? word);
  // Only punctuation ("!!!", "???"): compare it as written.
  return words.length ? words.join(' ') : text.trim().toLowerCase();
}

/** Without what is in brackets, or a guest named after "feat.". */
const plain = (text: string) =>
  text
    .replace(/\s*[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/\s+(feat|ft|featuring)\.?\s.*$/i, '')
    .trim();

/** 0 to 1: how alike two names are. 1 only when they are the same words in the same order. */
export function similarity(a: string | null | undefined, b: string | null | undefined): number {
  const [x, y] = [key(a), key(b)];
  if (!x || !y) return 0;
  if (x === y) return 1;
  const [px, py] = [key(plain(a!)), key(plain(b!))];
  if (px && px === py) return 0.9;
  const [wx, wy] = [x.split(' '), y.split(' ')];
  const left = [...wy];
  let shared = 0;
  for (const word of wx) {
    const at = left.indexOf(word);
    if (at === -1) continue;
    left.splice(at, 1);
    shared++;
  }
  return Math.min(0.89, (2 * shared) / (wx.length + wy.length));
}

/** The value most of the list has, ignoring empty ones, or null. */
export function mostCommon<T>(values: (T | null | undefined)[]): { value: T; count: number } | null {
  const counts = new Map<T, number>();
  for (const value of values) if (value !== null && value !== undefined && value !== '') counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: { value: T; count: number } | null = null;
  for (const [value, count] of counts) if (!best || count > best.count) best = { value, count };
  return best;
}
