import type { AlbumEditionView, AlbumFile, ArtistFolderView, FileJobView, ImportAlbum, ImportFolders, ImportLook, ManualImportResult, MovePlan, RecycleView, RemovalPreview, RenamePlan, RenameResult, TagPlan } from '@offbeat/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import path from 'node:path';
import { z } from 'zod';
import { MBID } from '../catalog/releases.js';
import { downloads, musicAlbums, musicFiles } from '../db/schema.js';
import { editionTrackCount } from '../integrations/musicbrainz/editions.js';
import { MusicBrainzError, MusicBrainzNotFound } from '../integrations/musicbrainz/client.js';
import { DownloadClientError } from '../downloads/client.js';
import { downloadFolders } from '../downloads/clients.js';
import { Blocked, StepFailed } from '../music/changes.js';
import { plainReason } from '../music/importer.js';
import { errorCode, isInside } from '../music/paths.js';
import { ManualImport } from '../music/manual-import.js';
import { asQuality } from '../music/quality.js';
import type { Recycled } from '../music/recycle-folder.js';
import { factsOf, parseStoredTags } from '../music/tags.js';
import { tracksOf } from '../music/albums.js';
import { Places } from '../music/places.js';
import { type Target, filesOf } from '../music/removing.js';
import { HttpError, parse } from './errors.js';

const mbidParams = z.object({ mbid: z.string().regex(MBID).transform((m) => m.toLowerCase()) });
const removeBody = z.object({ withFiles: z.boolean() });
const token = z.string().length(64);
const renameBody = z.object({ token });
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
const emptyBody = z.object({ files: z.number().int(), bytes: z.number().int() });
const editionBody = z.object({ releaseMbid: mbid });
const folderBody = z.object({ rootFolderId: z.number().int().positive() });
const choice = z.enum(['true', 'false']).default('false').transform((value) => value === 'true');
const tagsQuery = z.object({ cover: choice, clear: choice });
const tagsBody = z.object({ token, cover: z.boolean(), clear: z.boolean() });
const moveQuery = z.object({ to: z.coerce.number().int().positive() });
const moveBody = z.object({ rootFolderId: z.number().int().positive(), token });
/** Some albums have hundreds of editions. */
const MAX_EDITIONS = 100;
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

  const albumIdsOf = ({ artist, album }: Target): number[] =>
    album ? [album.id] : app.db.select({ id: musicAlbums.id }).from(musicAlbums).where(eq(musicAlbums.artistId, artist.id)).all().map((row) => row.id);

  const refuseWhileBusy = (target: Target) => {
    if (downloadsOf(target).some((row) => row.status === 'completed')) {
      throw new HttpError(409, 'A download of this is being imported right now. Try again when that is done.');
    }
    const ids = new Set(albumIdsOf(target));
    // Searches of a removed artist's albums end by themselves. An album stays known, so its search would go on to download.
    const searching = target.album ? app.acquisition.searching() : [app.acquisition.searchingNow];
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
    const albumIds = albumIdsOf(target);
    const { files } = await changing(() => store.remover.remove(target, { withFiles, check: () => refuseWhileBusy(target) }));
    app.acquisition.drop(albumIds);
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

  // Tags ----------------------------------------------------------------------

  for (const [kind, targetOf] of [['artists', artistTarget], ['albums', albumTarget]] as const) {
    app.get(`/manage/${kind}/:mbid/tags`, admin, async (request): Promise<TagPlan> => store.tagger.preview(targetOf(request.params), parse(tagsQuery, request.query)));
    app.post(`/manage/${kind}/:mbid/tags`, admin, async (request): Promise<FileJobView> => {
      const target = targetOf(request.params);
      const { token, ...choices } = parse(tagsBody, request.body);
      return changing(async () => ({ job: store.jobs.start('tags', (target.album ?? target.artist).mbid, (progress) => store.tagger.write(target, token, choices, progress)) }));
    });
  }

  // Files -----------------------------------------------------------------------

  app.get('/manage/albums/:mbid/files', mayDelete, async (request): Promise<AlbumFile[]> => {
    const { album } = albumTarget(request.params);
    const tracks = tracksOf(app.db, album!.id);
    const discs = new Set(tracks.map((track) => track.medium)).size > 1;
    const roots = store.folders.list();
    const rows = app.db.select().from(musicFiles).where(eq(musicFiles.albumId, album!.id)).orderBy(musicFiles.path).all();
    const files = rows.map((file) => {
      const at = tracks.findIndex((track) => track.fileId === file.id);
      const track = tracks[at];
      const root = roots.find((folder) => isInside(file.path, folder.path));
      return {
        at: at === -1 ? tracks.length : at,
        id: file.id,
        path: root ? path.relative(root.path, file.path).split(path.sep).join('/') : path.basename(file.path),
        size: file.size,
        quality: asQuality(file.quality),
        track: track ? (discs ? `${track.medium}-${track.position}` : String(track.position)) : null,
        title: track?.title ?? factsOf(parseStoredTags(file.tags), file.path).title,
      };
    });
    return files.sort((a, b) => a.at - b.at).map(({ at: _, ...file }) => file);
  });

  const recycleView = (recycled: Recycled[]): RecycleView => {
    const folders = recycled.map(({ path: folder, files }) => ({ path: folder, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) }));
    return { folders, files: folders.reduce((sum, f) => sum + f.files, 0), bytes: folders.reduce((sum, f) => sum + f.bytes, 0) };
  };
  app.get('/manage/recycle', admin, async (): Promise<RecycleView> => changing(async () => recycleView(await store.recycleFolder.look())));
  app.post('/manage/recycle/empty', admin, async (request): Promise<RecycleView> => {
    const seen = parse(emptyBody, request.body);
    return changing(() =>
      // Nothing that is on its way in or out may be caught by this.
      store.changes.exclusive(async () => {
        const recycled = await store.recycleFolder.look();
        const now = recycleView(recycled);
        if (now.files !== seen.files || now.bytes !== seen.bytes) throw new HttpError(409, 'The recycle folder has changed since you looked. Check it again before emptying it.');
        const failed = await store.recycleFolder.empty(recycled);
        request.log.info({ files: now.files - failed, bytes: now.bytes, failed }, 'Emptied the recycle folder');
        if (failed) throw new HttpError(422, `${failed} ${failed === 1 ? 'file' : 'files'} could not be deleted. Check the folder permissions for PUID and PGID.`);
        return recycleView(await store.recycleFolder.look());
      }),
    );
  });

  // Editing ---------------------------------------------------------------------

  app.get('/manage/albums/:mbid/editions', admin, async (request): Promise<AlbumEditionView[]> => {
    const { album } = albumTarget(request.params);
    const editions = await changing(() => app.musicbrainz.editions(album!.mbid));
    return editions
      .map((edition) => {
        const formats = new Map<string, number>();
        for (const { format } of edition.media) formats.set(format ?? 'Unknown', (formats.get(format ?? 'Unknown') ?? 0) + 1);
        return {
          releaseMbid: edition.id,
          date: edition.date,
          status: edition.status,
          format: [...formats].map(([format, n]) => (n > 1 ? `${n} x ${format}` : format)).join(', '),
          tracks: editionTrackCount(edition),
          current: edition.id === album!.releaseMbid,
        };
      })
      .filter((edition) => edition.tracks > 0 || edition.current)
      .sort((a, b) => Number(b.current) - Number(a.current) || Number(b.status === 'Official') - Number(a.status === 'Official') || (a.date ?? '9999').localeCompare(b.date ?? '9999'))
      .slice(0, MAX_EDITIONS);
  });
  app.put('/manage/albums/:mbid/edition', admin, async (request, reply) => {
    const { album } = albumTarget(request.params);
    const { releaseMbid } = parse(editionBody, request.body);
    await changing(() => store.editor.useEdition(album!, releaseMbid));
    return reply.code(204).send();
  });

  const folderView = (target: Target): ArtistFolderView => {
    const { artist } = target;
    const folders = store.editor.filesIn(artist);
    return { folders, current: folders.find((folder) => artist.path && isInside(artist.path, folder.path))?.id ?? null };
  };
  app.get('/manage/artists/:mbid/folder', admin, async (request): Promise<ArtistFolderView> => folderView(artistTarget(request.params)));
  app.put('/manage/artists/:mbid/folder', admin, async (request): Promise<ArtistFolderView> => {
    const { rootFolderId } = parse(folderBody, request.body);
    await changing(() => store.editor.useRootFolder(artistTarget(request.params).artist, rootFolderId));
    return folderView(artistTarget(request.params));
  });

  app.get('/manage/artists/:mbid/move', admin, async (request): Promise<MovePlan> => {
    const { artist } = artistTarget(request.params);
    const { to } = parse(moveQuery, request.query);
    return changing(() => store.mover.preview(artist, to));
  });
  app.post('/manage/artists/:mbid/move', admin, async (request): Promise<FileJobView> => {
    const { artist } = artistTarget(request.params);
    const { rootFolderId, token } = parse(moveBody, request.body);
    return changing(async () => ({ job: store.jobs.start('move', artist.mbid, (progress) => store.mover.move(artist, rootFolderId, token, progress)) }));
  });

  // Changes that take a while ---------------------------------------------------

  app.get('/manage/job', admin, async (): Promise<FileJobView> => ({ job: store.jobs.current() }));
  app.post('/manage/job/stop', admin, async (): Promise<FileJobView> => {
    store.jobs.stop();
    return { job: store.jobs.current() };
  });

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
      if (errorCode(error)?.startsWith('E')) {
        app.log.warn({ err: error }, 'Could not use the music files');
        throw new HttpError(422, plainReason(error));
      }
      throw error;
    }
  }
};
