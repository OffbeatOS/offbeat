import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { errorCode, isSame } from './paths.js';

export const RECYCLE_FOLDER = '.offbeat-recycle';
/** Folders that systems and NAS software keep for themselves, whose files are not the library. */
const SYSTEM_FOLDERS = new Set(
  [RECYCLE_FOLDER, '@eadir', '#recycle', '@recycle', '$recycle.bin', '.recycle', '.trash', '.trashes', '.appledouble', '.snapshots', '.snapshot', '.zfs', '.stversions', '.stfolder', 'lost+found', 'system volume information'],
);
export const isSystemName = (name: string) => SYSTEM_FOLDERS.has(name.toLowerCase()) || /^\.trash-\d+$/i.test(name);
const MAX_DEPTH = 24;

export interface FoundFile {
  path: string;
  size: number;
  /** Milliseconds. */
  modifiedAt: number;
}

export interface Walked {
  files: FoundFile[];
  folders: string[];
  /** Folders and files that could not be looked at. */
  problems: { path: string; error: unknown }[];
}

/**
 * Every file below a folder. Links are never followed: one could lead out of
 * the folder, or round in circles. Throws only when the folder itself cannot be read.
 */
export async function walk(
  root: string,
  { wanted = () => true, skip = [], stopped = () => false }: { wanted?: (name: string) => boolean; skip?: string[]; stopped?: () => boolean } = {},
): Promise<Walked> {
  const out: Walked = { files: [], folders: [], problems: [] };
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (stopped()) return;
    const entries = await readdir(folder, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    const files = entries.filter((e) => e.isFile() && wanted(e.name)).map((e) => path.join(folder, e.name));
    for (let i = 0; i < files.length; i += 16) {
      const found = await Promise.all(
        files.slice(i, i + 16).map(async (file): Promise<FoundFile | null> => {
          try {
            const info = await lstat(file);
            return info.isFile() ? { path: file, size: info.size, modifiedAt: Math.trunc(info.mtimeMs) } : null;
          } catch (error) {
            if (errorCode(error) !== 'ENOENT') out.problems.push({ path: file, error });
            return null;
          }
        }),
      );
      // In name order, whichever answered first: imports can depend on it.
      out.files.push(...found.filter((file) => file !== null));
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || isSystemName(entry.name)) continue;
      const child = path.join(folder, entry.name);
      if (skip.some((s) => isSame(s, child))) continue;
      out.folders.push(child);
      if (depth >= MAX_DEPTH) continue;
      try {
        await visit(child, depth + 1);
      } catch (error) {
        out.problems.push({ path: child, error });
      }
    }
  };
  await visit(root, 0);
  return out;
}
