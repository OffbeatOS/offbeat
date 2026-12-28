import type { LibrarySettingsView, ScanStatus, UnmatchedFile } from '@offbeat/shared';
import { isNull } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { constants } from 'node:fs';
import { access, opendir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { musicFiles } from '../db/schema.js';
import { namingExample, templateProblem } from '../music/naming.js';
import { libraryOptionsChangeSchema, loadDownloadPath, loadLibraryOptions, saveDownloadPath, saveLibraryOptions } from '../music/options.js';
import { isInside, isSame, overlaps, reasonFor, trimSlashes } from '../music/paths.js';
import { FolderProblem, isSystemFolder, resolved } from '../music/root-folders.js';
import { parseStoredTags } from '../music/tags.js';
import { HttpError, parse } from './errors.js';

const pathText = z.string().trim().min(1).max(1024);
const saveBody = z.object({
  options: libraryOptionsChangeSchema.optional(),
  downloadPath: z.object({ remote: pathText, local: pathText }).nullable().optional(),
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
      downloadPath: loadDownloadPath(app.settings),
      scan: app.fileStore.scanStatus(),
      namingExample: namingExample(options.naming),
    };
  };

  app.get('/settings/library', admin, view);

  app.put('/settings/library', admin, async (request): Promise<LibrarySettingsView> => {
    const { options, downloadPath } = parse(saveBody, request.body);
    // Everything is checked before anything is saved.
    const change = { ...options };
    if (change.naming !== undefined) {
      change.naming = change.naming.trim();
      const problem = templateProblem(change.naming);
      if (problem) throw new HttpError(400, `File names: ${problem}.`.replace(/\.\.$/, '.'));
    }
    if (change.qualities) change.qualities = [...new Set(change.qualities)];
    if (change.recycleFolder !== undefined) change.recycleFolder = await recycleFolder(change.recycleFolder);
    const download = downloadPath ? await downloadFolder(downloadPath) : downloadPath;

    if (options) saveLibraryOptions(app.settings, { ...loadLibraryOptions(app.settings), ...change });
    if (download !== undefined) saveDownloadPath(app.settings, download);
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

  app.get('/library/scan', async (): Promise<ScanStatus> => app.fileStore.scanStatus());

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

  const isOurs = async (folder: string) => isSystemFolder(folder, await Promise.all(app.fileStore.folders.own().map(resolved)));

  /** Null (or empty) goes back to a folder inside each music folder. */
  async function recycleFolder(input: string | null): Promise<string | null> {
    if (!input?.trim()) return null;
    const folder = await usableFolder(input, 'The recycle folder');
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

  async function downloadFolder({ remote, local }: { remote: string; local: string }): Promise<{ remote: string; local: string }> {
    if (!/^(\/|[a-z]:[\\/]|\\\\)/i.test(remote) || /^(\/+|[a-z]:[\\/]*)$/i.test(remote)) {
      throw new HttpError(400, "Enter the full path of SABnzbd's completed downloads folder, as SABnzbd sees it (for example /downloads/complete).");
    }
    const folder = await usableFolder(local, 'The downloads folder');
    const real = await resolved(folder);
    for (const root of app.fileStore.folders.list()) {
      if (overlaps(real, await resolved(root.path))) {
        throw new HttpError(400, `Finished downloads and music need separate folders, and neither can be inside the other. ${root.path} is a music folder.`);
      }
    }
    return { remote: trimSlashes(remote), local: folder };
  }

  async function usableFolder(input: string, what: string): Promise<string> {
    if (!path.isAbsolute(input.trim()) || input.includes('\0')) throw new HttpError(400, `${what} needs a full path, as Offbeat sees it.`);
    const folder = trimSlashes(path.resolve(input.trim()));
    try {
      await (await opendir(folder)).close();
    } catch (error) {
      throw new HttpError(400, `${what} ${folder} cannot be used. ${reasonFor(error)}`);
    }
    if ((await isOurs(folder)) || (await isOurs(await resolved(folder)))) throw new HttpError(400, `${what} cannot be ${folder}, because it belongs to the system.`);
    return folder;
  }
};
