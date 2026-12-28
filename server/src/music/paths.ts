import path from 'node:path';

const samePlatformCase = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

/** Whether `child` is somewhere below `root` (not `root` itself). Compares text only; resolve links first. */
export function isInside(child: string, root: string): boolean {
  const a = samePlatformCase(path.resolve(child));
  const b = samePlatformCase(path.resolve(root));
  return a !== b && a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

export const isSame = (a: string, b: string) => samePlatformCase(path.resolve(a)) === samePlatformCase(path.resolve(b));

/** The same folder, or one inside the other. */
export const overlaps = (a: string, b: string) => isSame(a, b) || isInside(a, b) || isInside(b, a);

/** Without slashes at the end, but a bare root ("/" or "C:\") stays whole. */
export function trimSlashes(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '');
  return trimmed === '' || /^[a-z]:$/i.test(trimmed) ? p : trimmed;
}

/**
 * Offbeat's path for something a download client names, when the two see the same folder
 * at different places. Null when `file` is not below `remote`, or tries to climb out.
 * Either side may use Windows or POSIX paths.
 */
export function mapPath(file: string, mapping: { remote: string; local: string }): string | null {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(mapping.remote);
  const split = (p: string) => p.split(windows ? /[\\/]+/ : /\/+/).filter((part) => part !== '');
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const root = split(mapping.remote);
  const parts = split(file);
  if (parts.length <= root.length || !root.every((part, i) => same(part, parts[i]!))) return null;
  const rest = parts.slice(root.length);
  if (rest.some((part) => part === '.' || part === '..')) return null;
  const local = path.resolve(mapping.local, ...rest);
  return isInside(local, mapping.local) ? local : null;
}

export const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** Why the disk said no, for the person who has to fix it. */
export function reasonFor(error: unknown): string {
  switch (errorCode(error)) {
    case 'ENOENT':
      return 'Not found. Check that the folder is mounted.';
    case 'EACCES':
    case 'EPERM':
      return 'Offbeat is not allowed to use it. Check the folder permissions for PUID and PGID.';
    case 'EROFS':
      return 'It is mounted read-only.';
    case 'ENOTDIR':
      return 'Part of the path is a file, not a folder.';
    case 'ENOSPC':
    case 'EDQUOT':
      return 'The disk is full.';
    case 'EIO':
      return 'The disk reported an error.';
    case 'ENAMETOOLONG':
      return 'The path is too long for this disk.';
    default:
      return error instanceof Error ? error.message : 'It could not be used.';
  }
}
