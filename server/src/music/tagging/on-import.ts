import type { FastifyBaseLogger } from 'fastify';
import path from 'node:path';
import type { SettingsStore } from '../../settings/store.js';
import { albumFolder } from '../groups.js';
import { loadLibraryOptions } from '../options.js';
import type { AudioInfo } from '../tags.js';
import { type FetchCover, findCover } from './cover.js';
import { type Cover, type Known, Unusual, editFor } from './fields.js';
import { type Stamp, canTag, inspect, writeTagged } from './write.js';

export interface ToTag extends Stamp {
  path: string;
  known: Known;
}
/** Writes a copy with the new tags under this name, and answers with what a scan would read in it. */
export type WriteCopy = (target: string) => Promise<AudioInfo>;

/**
 * Tags for files on their way into the library, when Settings asks for that. The download
 * is only read, since it can still be shared: its copy is what gets the tags.
 */
export class ImportTags {
  constructor(
    private readonly settings: SettingsStore,
    private readonly fetchCover: FetchCover,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** How to write each file, by its path. One that is missing is copied as it is: tags never hold up an import. */
  async prepare(files: ToTag[]): Promise<Map<string, WriteCopy>> {
    const out = new Map<string, WriteCopy>();
    const { writeTags, writeCovers } = loadLibraryOptions(this.settings);
    if (!writeTags) return out;
    const covers = new Map<string, Cover | null>();
    for (const file of files) {
      if (!canTag(file.path)) continue;
      try {
        const layout = await inspect(file.path);
        const set = editFor(layout, file.known);
        if (layout.conflict(set)) continue;
        let cover: Cover | null = null;
        if (writeCovers && !layout.pictures.length) {
          const { mbid } = file.known.album;
          if (!covers.has(mbid)) covers.set(mbid, await findCover([path.dirname(file.path), albumFolder(file.path)], mbid, this.fetchCover));
          cover = covers.get(mbid)!;
        }
        if (!cover && !Object.keys(set).length) continue;
        out.set(file.path, (target) => writeTagged(file.path, target, { set, cover, clear: false }, file));
      } catch (error) {
        this.log.info({ path: file.path, reason: error instanceof Unusual ? error.message : undefined, err: error instanceof Unusual ? undefined : error }, 'Importing a file without writing its tags');
      }
    }
    return out;
  }
}
