import type { LibraryOptions, ReleaseQuality } from '@offbeat/shared';
import { QUALITIES } from './options.js';

/** As shown in file names and messages. */
export const QUALITY_NAMES: Record<ReleaseQuality, string> = {
  'lossless-hires': 'Lossless 24-bit',
  lossless: 'Lossless',
  'mp3-320': 'MP3 320',
  'mp3-v0': 'MP3 V0',
  lossy: 'Lossy',
  unknown: 'Unknown',
};

/**
 * How good a quality is to this library's owner; higher is better. Their own
 * order comes first, and qualities they did not list are below all of those.
 */
export function qualityRank(quality: ReleaseQuality, options: Pick<LibraryOptions, 'qualities'>): number {
  const at = options.qualities.indexOf(quality);
  return at === -1 ? -1 - QUALITIES.indexOf(quality) : options.qualities.length - at;
}

export const asQuality = (value: string): ReleaseQuality => ((QUALITIES as readonly string[]).includes(value) ? (value as ReleaseQuality) : 'unknown');
