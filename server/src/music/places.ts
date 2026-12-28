import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Blocked } from './changes.js';
import { isInside, isSame, reasonFor } from './paths.js';
import type { RootFolders } from './root-folders.js';
import { isAudio } from './tags.js';
import { isSystemName } from './walk.js';

export interface Place {
  path: string;
  kind: 'library' | 'downloads';
}

export interface FolderList {
  /** The folder around this one, or null at the top. */
  parent: string | null;
  folders: string[];
  /** Audio files right in this folder. */
  files: number;
}

/** What download clients still unpack here is not complete yet. */
const UNFINISHED = /^_(unpack|failed)_/i;
const isHidden = (name: string) => isSystemName(name) || UNFINISHED.test(name);

/**
 * The only folders a person can look into: the music folders, and where
 * finished downloads are. Nothing outside them is ever named or read.
 */
export class Places {
  constructor(
    private readonly folders: RootFolders,
    /** Where finished downloads are, as Offbeat sees it. */
    private readonly downloads: () => string[],
  ) {}

  list(): Place[] {
    const library = this.folders.list().map((folder): Place => ({ path: folder.path, kind: 'library' }));
    const downloads = this.downloads()
      .filter((folder) => !library.some((place) => isSame(place.path, folder)))
      .map((folder): Place => ({ path: path.resolve(folder), kind: 'downloads' }));
    return [...library, ...downloads];
  }

  /** The place something is in. Throws for anything outside them, or behind a link that could lead outside. */
  async of(given: string): Promise<{ path: string; place: Place }> {
    const file = path.resolve(given);
    const place = this.list().find((p) => isSame(file, p.path) || isInside(file, p.path));
    const refused = new Blocked(['Choose something in your music folders or the finished downloads folder.']);
    if (!place || !path.isAbsolute(given) || given.includes('\0')) throw refused;
    const inside = path.relative(place.path, file);
    if (inside.split(path.sep).some(isHidden)) throw refused;
    let real: string;
    let base: string;
    try {
      [real, base] = await Promise.all([realpath(file), realpath(place.path)]);
    } catch (error) {
      throw new Blocked([`${file}: ${reasonFor(error)}`]);
    }
    if (!isSame(real, path.join(base, inside))) throw refused;
    return { path: file, place };
  }

  async open(given: string): Promise<FolderList> {
    const { path: folder, place } = await this.of(given);
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
      throw new Blocked([`${folder}: ${reasonFor(error)}`]);
    });
    return {
      parent: isSame(folder, place.path) ? null : path.dirname(folder),
      folders: entries
        .filter((entry) => entry.isDirectory() && !isHidden(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })),
      files: entries.filter((entry) => entry.isFile() && isAudio(entry.name)).length,
    };
  }
}
