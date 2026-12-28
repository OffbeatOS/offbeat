import type { ReleaseQuality } from '@offbeat/shared';

/** One wording for each quality, wherever releases or files are described. */
export const QUALITY_LABEL: Record<ReleaseQuality, string> = {
  'lossless-hires': 'Lossless 24-bit',
  lossless: 'Lossless',
  'mp3-320': 'MP3 320',
  'mp3-v0': 'MP3 V0',
  lossy: 'Lossy',
  unknown: 'Unknown quality',
};
