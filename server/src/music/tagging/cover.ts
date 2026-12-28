import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { type Cover, imageType } from './fields.js';

const NAMED = /^(cover|folder|front|album|artwork)\b.*\.(jpe?g|png)$/i;
/** Every track gets its own copy, so a scan of a booklet is no good. */
const MAX_BYTES = 5 * 1024 * 1024;

/** A cover from the internet, by release group, or null when there is none. */
export type FetchCover = (releaseGroupMbid: string) => Promise<{ body: Buffer } | null>;

/** The image file in one of these folders that is surely the cover, if there is one. */
export async function coverIn(folders: string[]): Promise<string | null> {
  for (const folder of new Set(folders)) {
    const names = (await readdir(folder).catch(() => [])).filter((name) => NAMED.test(name)).sort();
    for (const name of names) {
      const info = await lstat(path.join(folder, name)).catch(() => null);
      if (info?.isFile() && info.size > 0 && info.size <= MAX_BYTES) return path.join(folder, name);
    }
  }
  return null;
}

const asCover = (body: Buffer | undefined): Cover | null => {
  const mime = body && body.length <= MAX_BYTES ? imageType(body) : null;
  return mime && { body: body!, mime };
};

/** The cover to put into files: the one beside them, or else from the internet. Null when there is none to be had. */
export async function findCover(folders: string[], releaseGroupMbid: string, fetch: FetchCover): Promise<Cover | null> {
  const file = await coverIn(folders);
  const own = file ? asCover(await readFile(file).catch(() => undefined)) : null;
  return own ?? asCover((await fetch(releaseGroupMbid).catch(() => null))?.body);
}
