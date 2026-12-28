import type { ImportAlbum, ImportFolders, ImportLook, ManualImportResult, RemovalPreview, RenamePlan, RenameResult } from '@offbeat/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { downloads, musicAlbums } from '../db/schema.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { DownloadClientError } from '../downloads/client.js';
import { downloadFolders } from '../downloads/clients.js';
import { Blocked, StepFailed } from '../music/changes.js';
import { plainReason } from '../music/importer.js';
import { isInside } from '../music/paths.js';
import { ManualImport } from '../music/manual-import.js';
import { Places } from '../music/places.js';
import { type Target, filesOf } from '../music/removing.js';
import { HttpError, parse } from './errors.js';

const mbidParams = z.object({ mbid: z.string().regex(MBID).transform((m) => m.toLowerCase()) });
const removeBody = z.object({ withFiles: z.boolean() });
const renameBody = z.object({ token: z.string().length(64) });
const mbid = z.string().regex(MBID).transform((m) => m.toLowerCase());
const filePath = z.string().min(1).max(4096);
const importSource = z.union([z.strictObject({ downloadId: z.number().int().positive() }), z.strictObject({ path: filePath })]);
const foldersQuery = z.object({ path: filePath.optional() });
const matchBody = z.object({ source: importSource, albumMbid: mbid, paths: z.array(filePath).min(1).max(300) });
const importBody = z.object({
  source: importSource,
  files: z
    .array(
      z.object({
        path: filePath,
        size: z.number(),
        modifiedAt: z.number(),
        albumMbid: mbid,
        releaseMbid: mbid.nullable(),
        track: z.object({ medium: z.number().int(), position: z.number().int() }).nullable(),
      }),
    )
    .min(1)
    .max(300)
    .refine((files) => new Set(files.map((file) => file.path)).size === files.length, 'the same file is there twice'),
});
const filesBody = z.object({ ids: z.array(z.number().int().positive()).min(1).max(1000) });

/** Changing what is in the library already: removing, renaming, and sorting files by hand. */
export const manageRoutes: FastifyPluginAsync = async (app) => {
  const mayDelete = { config: { permission: 'delete' as const } };
  const admin = { config: { role: 'admin' as const } };
  const store = app.fileStore;

  const artistTarget = (params: unknown): Target => {
    const { mbid } = parse(mbidParams, params);
    const artist = app.library.byMbid(mbid);
    if (!artist) throw new HttpError(404, 'That artist is not in the library.');
    return { artist, album: null };
  };
  const albumTarget = (params: unknown): Target => {
    const { mbid } = parse(mbidParams, params);
    const album = app.db.select().from(musicAlbums).where(eq(musicAlbums.mbid, mbid)).get();
    const artist = album && app.library.artist(album.artistId);
    if (!album || !artist) throw new HttpError(404, 'That album is not in the library.');
    return { artist, album };
  };

  // Removing ------------------------------------------------------------------

  const downloadsOf = ({ artist, album }: Target) =>
    app.db
      .select()
      .from(downloads)
      .where(and(album ? eq(downloads.albumMbid, album.mbid) : eq(downloads.artistMbid, artist.mbid), inArray(downloads.status, ['active', 'completed', 'blocked', 'failed'])))
      .all();

  const refuseWhileBusy = (target: Target) => {
    if (downloadsOf(target).some((row) => row.status === 'completed')) {
      throw new HttpError(409, 'A download of this is being imported right now. Try again when that is done.');
    }
    const { artist, album } = target;
    const ids = new Set(app.db.select({ id: musicAlbums.id }).from(musicAlbums).where(eq(album ? musicAlbums.id : musicAlbums.artistId, album ? album.id : artist.id)).all().map((a) => a.id));
    // Searches of a removed artist's albums end by themselves. An album stays known, so its search would go on to download.
    const searching = album ? app.acquisition.searching() : [app.acquisition.searchingNow];
    if (searching.some((id) => id !== null && ids.has(id))) throw new HttpError(409, 'Offbeat is searching for this right now. Try again when that is done.');
  };

  const removalOf = (target: Target): RemovalPreview => {
    const files = filesOf(app.db, target);
    const roots = store.folders.list();
    return {
      title: target.album?.title ?? target.artist.name,
      files: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
      downloads: downloadsOf(target).filter((row) => row.status === 'active').length,
      recycleFolders: [...new Set(roots.filter((root) => files.some((file) => isInside(file.path, root.path))).map((root) => store.recycleFolder.of(root)))],
    };
  };

  const remove = async (target: Target, body: unknown) => {
    const { withFiles } = parse(removeBody, body);
    refuseWhileBusy(target);
    // First, so that nothing arrives for what is no longer there. Stopping one is all that a later failure leaves changed.
    for (const row of downloadsOf(target)) {
      try {
        await app.downloads.remove(row.id);
      } catch (error) {
        if (error instanceof DownloadClientError) throw new HttpError(422, `Its download could not be stopped, so nothing was removed. ${error.message}`);
        throw error;
      }
    }
    const { files } = await changing(() => store.remover.remove(target, { withFiles, check: () => refuseWhileBusy(target) }));
    app.log.info({ artist: target.artist.mbid, album: target.album?.mbid, files, withFiles }, 'Removed from the library');
    return { files };
  };

  app.get('/manage/artists/:mbid/removal', mayDelete, async (request): Promise<RemovalPreview> => removalOf(artistTarget(request.params)));
  app.get('/manage/albums/:mbid/removal', mayDelete, async (request): Promise<RemovalPreview> => removalOf(albumTarget(request.params)));
  app.post('/manage/artists/:mbid/remove', mayDelete, async (request) => remove(artistTarget(request.params), request.body));
  app.post('/manage/albums/:mbid/remove', mayDelete, async (request) => remove(albumTarget(request.params), request.body));

  app.post('/manage/files/remove', mayDelete, async (request, reply) => {
    const { ids } = parse(filesBody, request.body);
    await changing(() => store.recycle([...new Set(ids)]));
    return reply.code(204).send();
  });

  // Renaming ------------------------------------------------------------------

  for (const [kind, targetOf] of [['artists', artistTarget], ['albums', albumTarget]] as const) {
    app.get(`/manage/${kind}/:mbid/rename`, admin, async (request): Promise<RenamePlan> => store.renamer.preview(targetOf(request.params)));
    app.post(`/manage/${kind}/:mbid/rename`, admin, async (request): Promise<RenameResult> => {
      const { token } = parse(renameBody, request.body);
      return changing(() => store.renamer.rename(targetOf(request.params), token));
    });
  }

  // Sorting files by hand -----------------------------------------------------

  const places = new Places(store.folders, () => downloadFolders(app.settings));
  const manual = new ManualImport(app.db, store.metadata, store.importer, places, { get: (id) => app.downloads.get(id), pathMap: (id) => app.downloadClients.pathMap(id) }, app.log);

  app.get('/manage/import/folders', admin, async (request): Promise<ImportFolders> => changing(() => manual.folders(parse(foldersQuery, request.query).path ?? null)));
  app.post('/manage/import/look', admin, async (request): Promise<ImportLook> => changing(() => manual.look(parse(importSource, request.body))));
  app.post('/manage/import/match', admin, async (request): Promise<ImportAlbum> => {
    const { source, albumMbid, paths } = parse(matchBody, request.body);
    return changing(() => manual.match(albumMbid, paths, source));
  });
  app.post('/manage/import', admin, async (request): Promise<ManualImportResult> => {
    const { source, files } = parse(importBody, request.body);
    const result = await changing(() => manual.import(source, files));
    const row = 'downloadId' in source ? app.downloads.get(source.downloadId) : undefined;
    // The files are in the library by now. Both steps at once, so nothing tries to import it in between.
    if (row && app.downloads.unblock(row.id)) app.downloads.imported({ ...row, status: 'completed' }, result.upgraded);
    return result;
  });

  /** Disk trouble in plain words. The library is as it was by the time this answers. */
  async function changing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Blocked) throw new HttpError(422, error.reasons.join(' '));
      if (error instanceof MusicBrainzNotFound) throw new HttpError(404, error.message);
      if (error instanceof MusicBrainzError) throw new HttpError(503, error.message);
      if (error instanceof StepFailed) {
        app.log.warn({ err: error.cause, step: error.step }, 'A change to the music files failed and was undone');
        throw new HttpError(422, plainReason(error));
      }
      throw error;
    }
  }
};
