import type { ReleaseStatus, ReleaseType } from '@offbeat/shared';

/** Secondary types that make a release something other than a regular album or EP. */
const OTHER_SECONDARY = new Set([
  'live',
  'remix',
  'dj-mix',
  'mixtape/street',
  'demo',
  'interview',
  'spokenword',
  'audiobook',
  'audio drama',
  'field recording',
  'soundtrack',
]);

export function releaseType(primary: string | null | undefined, secondaryTypes: readonly string[] | null | undefined): ReleaseType {
  const secondary = (secondaryTypes ?? []).map((s) => s.toLowerCase());
  if (secondary.includes('compilation')) return 'Compilation';
  if (secondary.some((s) => OTHER_SECONDARY.has(s))) return 'Other';
  switch ((primary ?? '').toLowerCase()) {
    case 'album':
      return 'Album';
    case 'ep':
      return 'EP';
    case 'single':
      return 'Single';
    default:
      return 'Other';
  }
}

/** What the Artist page shows by default: albums, EPs, and compilations. Never crowded. */
export const SHOWN_TYPES: ReadonlySet<ReleaseType> = new Set(['Album', 'EP', 'Compilation']);

export function yearOf(date: string | null | undefined): number | null {
  const year = Number(date?.slice(0, 4));
  return Number.isFinite(year) && year > 0 ? year : null;
}

/** Status chip rules (docs/design). `total` is 0 while the track list is not known yet. */
export function albumStatus(album: { monitored: boolean; files: number; total: number }): ReleaseStatus {
  if (album.files > 0 && album.files >= album.total) return { kind: 'in-library' };
  if (album.files > 0) return { kind: 'partial', missingTracks: album.total - album.files };
  return album.monitored ? { kind: 'requested' } : { kind: 'available' };
}

/** Folds case, accents, and punctuation, for "is this the thing they typed" checks. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
