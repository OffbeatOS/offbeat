import type { LibrarySettingsView, ScanStatus, UnmatchedFile } from '@offbeat/shared';
import { isNull } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { constants } from 'node:fs';
import { access, opendir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { musicFiles } from '../db/schema.js';
import { namingExample, templateProblem } from '../music/naming.js';
import { libraryOptionsChangeSchema, loadLibraryOptions, saveLibraryOptions } from '../music/options.js';
import { isInside, isSame, reasonFor, trimSlashes } from '../music/paths.js';
import { FolderProblem, type RootFolders, isSystemFolder, resolved } from '../music/root-folders.js';
import { parseStoredTags } from '../music/tags.js';
import { HttpError, parse } from './errors.js';

const saveBody = z.object({
  options: libraryOptionsChangeSchema.optional(),
});
const folderBody = z.object({ path: z.string().max(1024) });
const folderParams = z.object({ id: z.coerce.number().int().positive() });

/** Settings, Library: root folders, how the library is kept, and scanning. */
export const librarySettingsRoutes: FastifyPluginAsync = async (app) => {
  const admin = { config: { role: 'admin' as const } };

  const view = async (): Promise<LibrarySettingsView> => {
    const options = loadLibraryOptions(app.settings);
    return {
      options,
      rootFolders: await app.fileStore.folders.view(),
      scan: app.fileStore.scanStatus(),
      namingExample: namingExample(options.naming),
    };
  };

  app.get('/settings/library', admin, view);

  app.put('/settings/library', admin, async (request): Promise<LibrarySettingsView> => {
    const { options } = parse(saveBody, request.body);
    // Everything is checked before anything is saved.
    const change = { ...options };
    if (change.naming !== undefined) {
      change.naming = change.naming.trim();
      const problem = templateProblem(change.naming);
      if (problem) throw new HttpError(400, `File names: ${problem}.`.replace(/\.\.$/, '.'));
    }
    if (change.qualities) change.qualities = [...new Set(change.qualities)];
    if (change.recycleFolder !== undefined) change.recycleFolder = await recycleFolder(change.recycleFolder);

    if (options) saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), ...change });
    return view();
  });

  app.post('/settings/library/folders', admin, async (request): Promise<LibrarySettingsView> => {
    const body = parse(folderBody, request.body);
    try {
      const folder = await app.fileStore.folders.add(body.path);
      request.log.info({ folder: folder.path }, 'Added a music folder');
    } catch (error) {
      if (error instanceof FolderProblem) throw new HttpError(400, error.message);
      throw error;
    }
    void app.fileStore.scan();
    return view();
  });

  app.delete('/settings/library/folders/:id', admin, async (request): Promise<LibrarySettingsView> => {
    const { id } = parse(folderParams, request.params);
    if (!app.fileStore.folders.remove(id)) throw new HttpError(404, 'That music folder is no longer in the list.');
    return view();
  });

  app.post('/library/scan', admin, async (): Promise<ScanStatus> => {
    if (!app.fileStore.folders.list().length) throw new HttpError(409, 'Add a music folder first.');
    void app.fileStore.scan();
    return app.fileStore.scanStatus();
  });

  app.get('/library/scan', async (request): Promise<ScanStatus> => {
    const status = app.fileStore.scanStatus();
    // It names folders on the server.
    return status.error && request.user!.role !== 'admin' ? { ...status, error: 'The scan had a problem. An admin can see more in Settings.' } : status;
  });

  app.get('/library/unmatched', admin, async (): Promise<UnmatchedFile[]> =>
    app.db
      .select({ id: musicFiles.id, path: musicFiles.path, tags: musicFiles.tags })
      .from(musicFiles)
      .where(isNull(musicFiles.albumId))
      .orderBy(musicFiles.path)
      .all()
      .map((row) => {
        const { artist, albumArtist, album, title } = parseStoredTags(row.tags);
        return { id: row.id, path: row.path, artist: albumArtist ?? artist, album, title };
      }),
  );

  /** Null (or empty) goes back to a folder inside each music folder. */
  async function recycleFolder(input: string | null): Promise<string | null> {
    if (!input?.trim()) return null;
    const folder = await usableFolder(app.fileStore.folders, input, 'The recycle folder');
    const real = await resolved(folder);
    for (const root of app.fileStore.folders.list()) {
      const realRoot = await resolved(root.path);
      if (isSame(real, realRoot) || isInside(realRoot, real)) throw new HttpError(400, `The recycle folder cannot be ${folder}, because your music folder ${root.path} is there.`);
    }
    try {
      await access(folder, constants.W_OK);
    } catch (error) {
      throw new HttpError(400, `The recycle folder ${folder} must be writable. ${reasonFor(error)}`);
    }
    return folder;
  }
};

/** A folder that exists and does not belong to the system, or a 400 that says what is wrong with it. */
export async function usableFolder(folders: RootFolders, input: string, what: string): Promise<string> {
  if (!path.isAbsolute(input.trim()) || input.includes('\0')) throw new HttpError(400, `${what} needs a full path, as Offbeat sees it.`);
  const folder = trimSlashes(path.resolve(input.trim()));
  try {
    await (await opendir(folder)).close();
  } catch (error) {
    throw new HttpError(400, `${what} ${folder} cannot be used. ${reasonFor(error)}`);
  }
  const own = await Promise.all(folders.own().map(resolved));
  if (isSystemFolder(folder, own) || isSystemFolder(await resolved(folder), own)) throw new HttpError(400, `${what} cannot be ${folder}, because it belongs to the system.`);
  return folder;
}
