import type { FoundRelease, ReleaseOptions, ReleaseRule, ReleaseScore } from '@offbeat/shared';
import { fold } from './match.js';

export const MAX_WORDS = 200;
/** Longer names say nothing more, and an indexer chooses how long they are. */
const MAX_TITLE = 300;
const MB = 1024 * 1024;

export type Scored = Pick<FoundRelease, 'title' | 'indexer' | 'protocol' | 'sizeBytes'>;
/** Null while there are no rules and no lowest score, so nothing is said about scores then. */
export type Scorer = (release: Scored) => ReleaseScore | null;

/** Words, with accents, case, and punctuation taken out of it. `*` is kept for patterns. */
const split = (text: string, keepStars: boolean): string[] =>
  fold(text)
    .split(keepStars ? /[^\p{L}\p{N}\p{M}*]+/u : /[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean);

/** The choices of a rule, each a list of words that must follow each other. */
const choicesOf = (words: string): string[][] => words.split(',').map((choice) => split(choice, true)).filter((choice) => choice.length > 0);

/** Whether each choice says something: one of only stars would fit every name. */
export const validWords = (words: string): boolean => !words.trim() || words.split(',').every((choice) => /[\p{L}\p{N}]/u.test(choice));

/**
 * Whether a word fits a pattern in which `*` stands for any characters, or none. Written out, not
 * made into a regular expression: a person's pattern could make one of those run for hours. This
 * takes at most the length of one times the length of the other.
 */
export function fits(word: string, pattern: string): boolean {
  let w = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (w < word.length) {
    if (pattern[p] === '*') {
      star = p++;
      from = w;
    } else if (pattern[p] === word[w]) {
      p++;
      w++;
    } else if (star !== -1) {
      // The last star takes one more character.
      p = star + 1;
      w = ++from;
    } else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

const follows = (name: string[], choice: string[]): boolean =>
  name.some((_, at) => at + choice.length <= name.length && choice.every((pattern, i) => fits(name[at + i]!, pattern)));

type Prepared = ReleaseRule & { choices: string[][] };

function applies(rule: Prepared, release: Scored, name: string[]): boolean {
  const { choices, indexer, protocol, minMb, maxMb } = rule;
  if (protocol && release.protocol !== protocol) return false;
  if (indexer && release.indexer.toLowerCase() !== indexer.toLowerCase()) return false;
  if (minMb !== null || maxMb !== null) {
    if (!release.sizeBytes) return false;
    if (release.sizeBytes < (minMb ?? 0) * MB || release.sizeBytes > (maxMb ?? Infinity) * MB) return false;
  }
  return !choices.length || choices.some((choice) => follows(name, choice));
}

/** Gives releases the points of the rules in Settings, Releases. */
export function scorer({ rules, minScore }: Pick<ReleaseOptions, 'rules' | 'minScore'>): Scorer {
  if (!rules.length && minScore === null) return () => null;
  const prepared = rules.map((rule): Prepared => ({ ...rule, choices: choicesOf(rule.words) }));
  return (release) => {
    const name = split(release.title.slice(0, MAX_TITLE), false);
    const fitting = prepared.filter((rule) => applies(rule, release, name)).map(({ name: label, score }) => ({ name: label, score }));
    const total = fitting.reduce((sum, rule) => sum + (rule.score ?? 0), 0);
    const never = fitting.some((rule) => rule.score === null);
    return { total, refused: never ? 'never' : minScore !== null && total < minScore ? 'too low' : null, rules: fitting };
  };
}
