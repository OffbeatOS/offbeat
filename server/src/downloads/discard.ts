import type { PathMap } from '@offbeat/shared';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../api/errors.js';
import { Blocked } from '../music/changes.js';
import type { FileStore } from '../music/files.js';
import { plainReason } from '../music/importer.js';
import { exists, removeIfEmpty } from '../music/moves.js';
import { errorCode, isInside, mapPath, overlaps, reasonFor } from '../music/paths.js';
import { type RootFolders, isSystemFolder, resolved } from '../music/root-folders.js';
import { walk } from '../music/walk.js';
import { plainName } from './client.js';

/** Long names are cut short by some clients. */
const COMPARED = 40;

export interface Discard {
  /** Where the client says the files are. */
  path: string;
  /** What the job was called there. */
  title: string;
  client: { name: string; pathMap: PathMap | null };
}

/** Whether a finished download is surely in a folder (or a file) of its own, going by its name. */
export function isOwnFolder(real: string, isFile: boolean, title: string): boolean {
  const name = plainName(isFile ? path.parse(real).name : path.basename(real));
  const wanted = plainName(title).slice(0, COMPARED);
  return wanted !== '' && name.startsWith(wanted);
}

/**
 * Whether a finished download is where Offbeat can see it, and apart from the music folders, so a
 * client that deletes it cannot take anything of the library along.
 */
export async function isApart(remote: string, map: PathMap | null, folders: RootFolders): Promise<boolean> {
  const local = map ? mapPath(remote, map) : path.resolve(remote);
  const real = local === null ? null : await realpath(local).catch(() => null);
  if (real === null || isSystemFolder(real, await Promise.all(folders.own().map(resolved)))) return false;
  for (const root of folders.list()) if (overlaps(real, await resolved(root.path))) return false;
  return true;
}

/**
 * Takes a finished download out of the downloads folder. Its files go to the recycle folder, as
 * everything Offbeat takes away does. Refuses, changing nothing, unless the folder is surely this
 * download's own: without a folder per job, a client names the one all its downloads are in.
 */
export async function discardFiles({ path: remote, title, client }: Discard, store: Pick<FileStore, 'folders' | 'changes' | 'recycleFolder'>): Promise<void> {
  const { folders } = store;
  const refuse = (why: string) => new HttpError(422, `${why} Nothing was deleted. Dismiss it without deleting, and remove the files in ${client.name}.`);
  const map = client.pathMap;
  const local = map ? mapPath(remote, map) : path.resolve(remote);
  if (local === null) throw refuse(`${client.name} put this download outside ${map!.remote}, the folder set for it in Settings.`);
  let real: string;
  let isFile: boolean;
  try {
    real = await realpath(local);
    isFile = (await stat(real)).isFile();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw refuse(`${local}: ${reasonFor(error)}`);
    // Gone already, or never visible from here? The folder it was in tells.
    if (await exists(path.dirname(local))) return;
    throw refuse(`Offbeat cannot find ${local}.`);
  }
  if (!isOwnFolder(real, isFile, title)) throw refuse(`Offbeat is not sure that ${local} holds only this download.`);
  if (map && !isInside(real, await resolved(map.local))) throw refuse(`${local} leads outside the downloads folder.`);
  if (isSystemFolder(real, await Promise.all(folders.own().map(resolved)))) throw refuse(`${local} is not a downloads folder.`);
  const roots = folders.list();
  for (const root of roots) if (overlaps(real, await resolved(root.path))) throw refuse(`${local} is in the music folder ${root.path}.`);

  try {
    // While nothing else changes files, and all of them or none.
    await store.changes.exclusive(async () => {
      const found = isFile ? null : await walk(real);
      if (found?.problems[0]) throw found.problems[0].error;
      const moves = await store.recycleFolder.discard(found ? found.files.map((file) => file.path) : [real], path.dirname(real));
      if (!moves) throw refuse('There is no music folder, and so no recycle folder.');
      await store.changes.run(moves, async () => () => undefined);
      if (!found) return;
      for (const folder of found.folders.reverse()) await removeIfEmpty(folder);
      await removeIfEmpty(real);
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Blocked) throw new HttpError(422, error.reasons.join(' '));
    throw new HttpError(422, plainReason(error));
  }
}
