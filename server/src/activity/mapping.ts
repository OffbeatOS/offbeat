import type { ActivityState } from '@offbeat/shared';

/** A download client's `hh:mm:ss` or `d.hh:mm:ss` in words. */
export function formatTimeLeft(timeleft: string | null | undefined): string {
  const match = timeleft?.match(/^(?:(\d+)\.)?(\d+):(\d+):(\d+)/);
  if (!match) return '';
  const minutes = Number(match[1] ?? 0) * 1440 + Number(match[2]) * 60 + Number(match[3]);
  if (minutes === 0) return 'less than a minute left';
  if (minutes < 60) return `about ${minutes} min left`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} ${hours === 1 ? 'hour' : 'hours'} left`;
}

/** States that change on their own, so the poller should check often. */
export const ACTIVE_STATES: ReadonlySet<ActivityState> = new Set(['adding', 'searching', 'queued', 'downloading', 'processing', 'importing']);
