import type { PathMap } from '@offbeat/shared';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../api/errors.js';
import { exists, moveFile, removeIfEmpty } from '../music/moves.js';
import { errorCode, isInside, mapPath, overlaps, reasonFor } from '../music/paths.js';
import { type RootFolders, isSystemFolder, resolved } from '../music/root-folders.js';
import { RECYCLE_FOLDER, walk } from '../music/walk.js';

/** Letters and digits only: clients replace other characters in folder names, each in its own way. */
const plain = (text: string) =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
/** Long names are cut short by some clients. */
const COMPARED = 40;

export interface Discard {
  /** Where the client says the files are. */
  path: string;
  /** What the job was called there. */
  title: string;
  client: { name: string; pathMap: PathMap | null };
}

/**
 * Takes a finished download out of the downloads folder. Its files go to the recycle folder, as
 * everything Offbeat takes away does. Refuses, changing nothing, unless the folder is surely this
 * download's own: without a folder per job, a client names the one all its downloads are in.
 */
export async function discardFiles({ path: remote, title, client }: Discard, folders: RootFolders, recycleFolder: string | null): Promise<void> {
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
  const name = plain(isFile ? path.parse(real).name : path.basename(real));
  const wanted = plain(title).slice(0, COMPARED);
  if (!wanted || !name.startsWith(wanted)) throw refuse(`Offbeat is not sure that ${local} holds only this download.`);
  if (map && !isInside(real, await resolved(map.local))) throw refuse(`${local} leads outside the downloads folder.`);
  if (isSystemFolder(real, await Promise.all(folders.own().map(resolved)))) throw refuse(`${local} is not a downloads folder.`);
  const roots = folders.list();
  for (const root of roots) if (overlaps(real, await resolved(root.path))) throw refuse(`${local} is in the music folder ${root.path}.`);
  const recycle = recycleFolder ?? (roots[0] ? path.join(roots[0].path, RECYCLE_FOLDER) : null);
  if (!recycle) throw refuse('There is no music folder, and so no recycle folder.');

  const to = path.join(recycle, new Date().toISOString().slice(0, 10), 'Downloads');
  try {
    if (isFile) {
      await moveFile(real, path.join(to, path.basename(real)));
      return;
    }
    const found = await walk(real);
    if (found.problems[0]) throw found.problems[0].error;
    for (const file of found.files) await moveFile(file.path, path.join(to, path.basename(real), path.relative(real, file.path)));
    for (const folder of found.folders.reverse()) await removeIfEmpty(folder);
    await removeIfEmpty(real);
  } catch (error) {
    // Files already moved are safe in the recycle folder, and trying again moves the rest.
    throw new HttpError(422, `The files could not all be moved to the recycle folder ${recycle}. ${reasonFor(error)}`);
  }
}
