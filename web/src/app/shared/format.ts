/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) return 'just now';
  const units: [number, string][] = [
    [60 * 60 * 24, 'day'],
    [60 * 60, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, name] of units) {
    const count = Math.floor(seconds / size);
    if (count >= 1) return `${count} ${name}${count === 1 ? '' : 's'} ago`;
  }
  return '1 minute ago';
}

/** "a few minutes", "about 25 minutes", "about 3 hours", "about 2 days": how long until then. */
export function timeUntil(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, (Date.parse(iso) - now) / 60_000);
  if (minutes < 8) return 'a few minutes';
  if (minutes < 55) return `about ${Math.round(minutes / 5) * 5} minutes`;
  const hours = Math.max(1, Math.round(minutes / 60));
  if (hours < 36) return `about ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  return `about ${Math.round(hours / 24)} days`;
}

/** "850 MB", "1.2 GB", "3.4 TB". */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const units = ['MB', 'GB', 'TB'];
  let value = bytes / 1024 ** 2;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "3:07", or "1:02:05" past an hour, for track lengths and the player's clock. */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** A score with its sign: +10, 0, or -5. */
export const signed = (value: number): string => (value > 0 ? `+${value}` : String(value));
