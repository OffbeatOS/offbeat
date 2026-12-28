import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicFiles } from '../db/schema.js';
import type { MusicArtist } from './contracts.js';
import { isInside, isSame } from './paths.js';
import type { RootFolder } from './root-folders.js';

/** The name of the folder in `root` that holds this artist, when there is exactly one and it is theirs alone. */
export function artistFolder(db: Db, artist: MusicArtist, root: RootFolder): string | null {
  if (artist.path && isInside(artist.path, root.path) && isSame(path.dirname(artist.path), root.path)) return path.basename(artist.path);
  const top = (file: string) => {
    const parts = path.relative(root.path, file).split(path.sep);
    return parts.length > 2 ? parts[0]! : null;
  };
  const inRoot = db
    .select({ path: musicFiles.path, artistId: musicFiles.artistId })
    .from(musicFiles)
    .all()
    .filter((file) => isInside(file.path, root.path));
  const theirs = new Set(inRoot.filter((file) => file.artistId === artist.id).map((file) => top(file.path)));
  const [only] = theirs;
  if (theirs.size !== 1 || !only) return null;
  return inRoot.some((file) => file.artistId !== null && file.artistId !== artist.id && top(file.path) === only) ? null : only;
}
