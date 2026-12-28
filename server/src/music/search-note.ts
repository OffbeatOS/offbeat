import type { FoundRelease, ReleaseQuality } from '@offbeat/shared';
import { type PickRules, type Shortfall, shortfall } from './pick.js';
import { QUALITY_NAMES } from './quality.js';

/** Rejections that only say it is something else entirely. */
const UNRELATED = new Set(['A different artist', 'A different album', 'Not a music release']);

export interface SearchOutcome {
  releases: FoundRelease[];
  rules: PickRules;
  current: ReleaseQuality | null;
  /** What the indexers or the download client said when they refused the releases that were chosen. */
  refusals: string[];
}

/**
 * Why a search downloaded nothing, in plain words. Of everything that was found, the
 * releases that came closest decide what it says.
 */
export function searchNote({ releases, rules, current, refusals }: SearchOutcome): string {
  if (refusals.length) {
    const found = refusals.length === 1 ? 'A release was found' : `${refusals.length} releases were found`;
    return `${found}, but could not be downloaded. ${sentence(refusals.at(-1)!)}`;
  }
  if (!releases.length) return 'Nothing found.';
  const by = new Map<Shortfall | null, FoundRelease[]>();
  for (const release of releases) {
    const kind = shortfall(release, rules, current);
    by.set(kind, [...(by.get(kind) ?? []), release]);
  }
  const { takes } = rules;
  if (by.has('waiting')) {
    const [found, preferred] = takes?.preferred === 'torrent' ? ['on Usenet', 'a torrent'] : ['as a torrent', 'a Usenet release'];
    return `Found ${found}. Offbeat gives ${preferred} ${takes?.delayHours === 1 ? 'an hour' : `${takes?.delayHours} hours`} to appear first.`;
  }
  const tried = by.get('tried');
  if (tried) return tried.length === 1 ? 'The only release that fits was tried before.' : `The ${tried.length} releases that fit were all tried before.`;
  if (by.has('seeders')) return 'Found only as torrents that too few people share.';
  if (by.has('no better')) return `Nothing better than the ${current ? QUALITY_NAMES[current] : 'files'} you have.`;
  if (by.has('rules')) return 'Found only releases that the rules in Settings, Releases leave out.';
  const quality = by.get('quality');
  if (quality) return `Found only in ${list([...new Set(quality.map((r) => QUALITY_NAMES[r.quality]))])}, which you do not accept.`;
  const noClient = by.get('no client');
  if (noClient) return noClient[0]!.protocol === 'torrent' ? 'Found only as torrents, and no torrent client is connected.' : 'Found only on Usenet, and no Usenet download client is connected.';
  const unsure = by.get('unsure');
  if (unsure) return `${counted(unsure.length)} found, none sure enough to download without asking you.`;
  const close = releases.filter((r) => !r.reasons.some((reason) => UNRELATED.has(reason))).sort((a, b) => b.confidence - a.confidence)[0];
  if (close?.reasons.length) return `${counted(releases.length)} found, but none fits. About the closest one: ${lower(sentence(close.reasons[0]!))}`;
  return `${counted(releases.length)} found, but none of them is this album.`;
}

const counted = (n: number) => (n === 1 ? '1 release' : `${n} releases`);
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const list = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]!);
