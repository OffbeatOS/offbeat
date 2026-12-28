import { lstat, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { SettingsStore } from '../settings/store.js';
import type { Move } from './changes.js';
import { freeName, nameKey, removeIfEmpty } from './moves.js';
import { loadLibraryOptions } from './options.js';
import { isInside } from './paths.js';
import type { RootFolder, RootFolders } from './root-folders.js';
import { type FoundFile, RECYCLE_FOLDER, walk } from './walk.js';

export interface Recycled {
  /** The folder itself, as Offbeat sees it. */
  path: string;
  files: FoundFile[];
}

/**
 * Where files go when they leave the library. Always a folder of Offbeat's own
 * name, inside the one chosen in Settings too, so emptying it can never reach
 * anything else someone keeps there.
 */
export class RecycleFolder {
  constructor(
    private readonly settings: SettingsStore,
    private readonly folders: RootFolders,
  ) {}

  /** Where files of a music folder go. */
  of(root: RootFolder): string {
    return path.join(loadLibraryOptions(this.settings).recycleFolder ?? root.path, RECYCLE_FOLDER);
  }

  /** The step that takes a file out of the library. `taken` collects the names that steps already use. Null when it is in no music folder. */
  async move(file: string, taken: Set<string>): Promise<Move | null> {
    const root = this.folders.list().find((folder) => isInside(file, folder.path));
    if (!root) return null;
    const within = this.of(root);
    const day = new Date().toISOString().slice(0, 10);
    const to = await freeName(path.join(within, day, path.relative(root.path, file)), taken);
    taken.add(nameKey(to));
    return { do: 'move', from: file, to, within };
  }

  /** The steps that throw away files of a download, which are in no music folder. Null when there is nowhere to put them. */
  async discard(files: string[], base: string): Promise<Move[] | null> {
    const [root] = this.folders.list();
    if (!root) return null;
    const within = this.of(root);
    const taken = new Set<string>();
    const moves: Move[] = [];
    for (const file of files) {
      const to = await freeName(path.join(within, new Date().toISOString().slice(0, 10), 'Downloads', path.relative(base, file)), taken);
      taken.add(nameKey(to));
      moves.push({ do: 'move', from: file, to, within });
    }
    return moves;
  }

  /** What is in the recycle folders. */
  async look(): Promise<Recycled[]> {
    const out: Recycled[] = [];
    const roots = this.folders.list();
    // The ones in the music folders too: files stay where they are when the setting changes.
    for (const folder of new Set([...roots.map((root) => this.of(root)), ...roots.map((root) => path.join(root.path, RECYCLE_FOLDER))])) {
      // A link here could lead to a folder that is not a recycle folder at all.
      const info = await lstat(folder).catch(() => null);
      out.push({ path: folder, files: info?.isDirectory() ? (await walk(folder)).files : [] });
    }
    return out;
  }

  /** Deletes these files for good, and the folders that leaves empty. The only place Offbeat does that to music. */
  async empty(recycled: Recycled[]): Promise<number> {
    let failed = 0;
    for (const { path: folder, files } of recycled) {
      for (const file of files) {
        if (!isInside(file.path, folder)) continue;
        await unlink(file.path).catch(() => failed++);
      }
      if (!files.length) continue;
      const { folders } = await walk(folder);
      for (const child of folders.reverse()) await removeIfEmpty(child);
      await rmdir(folder).catch(() => undefined);
    }
    return failed;
  }
}
