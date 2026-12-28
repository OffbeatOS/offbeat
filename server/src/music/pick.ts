import type { FoundRelease, LibraryOptions, ReleaseOptions, ReleaseQuality } from '@offbeat/shared';
import type { Pick } from './contracts.js';

/** How sure the finder must be before Offbeat downloads something without asking. */
export const SURE = 80;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The wait between searches for one album: it doubles from the first to the last. */
export const WAITS = {
  missing: { min: 12 * HOUR_MS, max: 30 * DAY_MS },
  upgrade: { min: 3 * DAY_MS, max: 60 * DAY_MS },
} as const;

type Qualities = globalThis.Pick<LibraryOptions, 'qualities' | 'upgradeUntil'>;

/** What the library has of an album. */
export interface AlbumFiles {
  /** Whether tracks are missing (all of them, when there are no files). */
  missing: boolean;
  /** The worst quality among its files; null without files. */
  quality: ReleaseQuality | null;
}

/** What may be downloaded, and what goes first, beyond quality. */
export interface Takes extends Omit<ReleaseOptions, 'rules' | 'minScore'> {
  /** What there is a download client for. */
  downloadable: FoundRelease['protocol'][];
  now: number;
}

export interface PickRules extends Qualities {
  /** Tracks are missing, so the same quality as what is there is still worth having. */
  missing: boolean;
  /** FoundRelease ids never to take: they failed, or were tried before. */
  blocked: ReadonlySet<string>;
  /** Names of releases that failed. The same post on another indexer usually fails too, so it goes last. */
  failedTitles?: ReadonlySet<string>;
  /** Usenet only when left out. */
  takes?: Takes;
}

const USENET_ONLY: Takes = { downloadable: ['usenet'], preferred: 'usenet', delayHours: 0, minSeeders: 1, now: 0 };

/** Place in the list of wanted qualities, 0 being the best; unwanted ones come after all of them. */
function rank(quality: ReleaseQuality, qualities: ReleaseQuality[]): number {
  const at = qualities.indexOf(quality);
  return at === -1 ? qualities.length : at;
}

export const worstQuality = (found: ReleaseQuality[], qualities: ReleaseQuality[]): ReleaseQuality | null =>
  found.reduce<ReleaseQuality | null>((worst, q) => (worst === null || rank(q, qualities) > rank(worst, qualities) ? q : worst), null);

/** Whether files of this quality should still be replaced by better ones. */
function wantsUpgrade(current: ReleaseQuality, { qualities, upgradeUntil }: Qualities): boolean {
  if (upgradeUntil === null) return false;
  // A target that is no longer accepted means the best that is.
  return rank(current, qualities) > Math.max(0, qualities.indexOf(upgradeUntil));
}

/** Why an album should be searched for, or null when what is there is good enough. */
export function wanted(files: AlbumFiles, options: Qualities): 'missing' | 'upgrade' | null {
  if (files.missing || files.quality === null) return 'missing';
  return wantsUpgrade(files.quality, options) ? 'upgrade' : null;
}

/**
 * What keeps a release from being downloaded by itself, from furthest off to closest:
 * it is not the album, it may not be, there is no client for it, its quality is not accepted, a
 * rule in Settings leaves it out, it is no better than what is there, too few people share it, it
 * had its chance before, or it waits for one of the preferred kind. Null when nothing does.
 */
export type Shortfall = 'not it' | 'unsure' | 'no client' | 'quality' | 'rules' | 'no better' | 'seeders' | 'tried' | 'waiting';

/** When a release of the kind that is not preferred may be taken, or null when it does not have to wait. */
export function waitsUntil({ protocol, postedAt }: FoundRelease, { downloadable, preferred, delayHours, now }: Takes): number | null {
  if (protocol === preferred || !downloadable.includes(preferred) || !postedAt) return null;
  const posted = Date.parse(postedAt);
  // More than a clock that is off: such a date says nothing, and must not hold a release up.
  if (posted > now + DAY_MS) return null;
  const until = posted + delayHours * HOUR_MS;
  return until > now ? until : null;
}

export function shortfall(release: FoundRelease, rules: PickRules, current: ReleaseQuality | null): Shortfall | null {
  const { qualities, blocked, missing, takes = USENET_ONLY } = rules;
  if (!release.accepted) return 'not it';
  if (release.confidence < SURE) return 'unsure';
  if (!takes.downloadable.includes(release.protocol)) return 'no client';
  if (!qualities.includes(release.quality)) return 'quality';
  if (release.score?.refused) return 'rules';
  const have = current === null ? Infinity : rank(current, qualities) + (missing ? 1 : 0);
  if (rank(release.quality, qualities) >= have) return 'no better';
  if (release.protocol === 'torrent' && (release.seeders ?? 0) < Math.max(1, takes.minSeeders)) return 'seeders';
  if (blocked.has(release.id)) return 'tried';
  return waitsUntil(release, takes) === null ? null : 'waiting';
}

/** Chooses the release to download by itself: surely the album, in the best accepted quality, and better than what is there. */
export const picker =
  (rules: PickRules): Pick =>
  (releases, current) => {
    const { qualities, missing, failedTitles, takes = USENET_ONLY } = rules;
    if (current !== null && !missing && !wantsUpgrade(current, rules)) return null;
    const good = releases.filter((release) => shortfall(release, rules, current) === null);
    const failed = (r: FoundRelease) => Number(failedTitles?.has(r.title) ?? false);
    const points = (r: FoundRelease) => r.score?.total ?? 0;
    const other = (r: FoundRelease) => Number(r.protocol !== takes.preferred);
    return (
      good.sort(
        (a, b) =>
          rank(a.quality, qualities) - rank(b.quality, qualities) ||
          failed(a) - failed(b) ||
          points(b) - points(a) ||
          other(a) - other(b) ||
          b.confidence - a.confidence ||
          (b.seeders ?? 0) - (a.seeders ?? 0) ||
          // Newer posts are more likely to still be complete.
          (a.ageDays ?? Infinity) - (b.ageDays ?? Infinity) ||
          0,
      )[0] ?? null
    );
  };

/** When a YYYY, YYYY-MM, or YYYY-MM-DD release date begins, or null when it is unknown. */
export function releaseTime(date: string | null): number | null {
  const time = date && /^\d{4}(-\d{2}){0,2}$/.test(date) ? Date.parse(date) : NaN;
  return Number.isNaN(time) ? null : time;
}

/**
 * When to search for an album next. The wait is as long as the time between wanting it and
 * the last search, so it doubles each time without having to count searches. A search from
 * before `since` (before the release date, for example) does not count.
 */
export function nextSearchAt(kind: 'missing' | 'upgrade', since: number, searchedAt: number | null): number {
  if (searchedAt === null || searchedAt < since) return since;
  const { min, max } = WAITS[kind];
  return searchedAt + Math.min(max, Math.max(min, searchedAt - since));
}
