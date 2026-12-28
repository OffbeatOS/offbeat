import { eq } from 'drizzle-orm';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicArtists, musicFiles, musicTracks } from '../db/schema.js';
import type { SettingsStore } from '../settings/store.js';
import { linkFiles, tracksOf } from './albums.js';
import { artistFolder } from './artist-folder.js';
import { Blocked, type FileChanges } from './changes.js';
import type { Metadata, MusicAlbum, MusicArtist } from './contracts.js';
import { matchTracks } from './match.js';
import { safeName } from './naming.js';
import { isInside } from './paths.js';
import type { RootFolders } from './root-folders.js';
import { factsOf, parseStoredTags } from './tags.js';

/** Choices about an artist or album that move no files. */
export class LibraryEditor {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly metadata: Metadata,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
  ) {}

  /** Uses another edition's track list, and puts the album's files on it again. No file leaves the album. */
  useEdition(album: MusicAlbum, releaseMbid: string): Promise<void> {
    return this.changes.exclusive(async () => {
      const before = new Set(tracksOf(this.db, album.id).flatMap((track) => track.fileId ?? []));
      await this.metadata.useRelease(album.id, releaseMbid);
      this.db.transaction((tx) => {
        const tracks = tracksOf(tx as unknown as Db, album.id);
        const files = tx.select().from(musicFiles).where(eq(musicFiles.albumId, album.id)).all();
        // The files in use first; another copy of a track only gets what they leave.
        const used = files.filter((file) => before.has(file.id));
        const at = new Map<number, number>();
        for (const pair of matchTracks(used.map((file) => factsOf(parseStoredTags(file.tags), file.path)), tracks)) at.set(tracks[pair.track]!.id, used[pair.file]!.id);
        const placed = new Set(at.values());
        // One that fits nothing by its tags stays where the change of edition put it.
        for (const { id, fileId } of tracks) {
          if (fileId === null || at.has(id) || placed.has(fileId)) continue;
          at.set(id, fileId);
          placed.add(fileId);
        }
        tx.update(musicTracks).set({ fileId: null }).where(eq(musicTracks.albumId, album.id)).run();
        for (const [track, fileId] of at) tx.update(musicTracks).set({ fileId }).where(eq(musicTracks.id, track)).run();
        linkFiles(tx as unknown as Db, this.settings, album.id, files.filter((file) => !placed.has(file.id)).map((file) => file.id));
      });
    });
  }

  /** Where new albums of an artist go. Files that are there already stay in their folder. */
  useRootFolder(artist: MusicArtist, rootFolderId: number): Promise<void> {
    return this.changes.exclusive(async () => {
      const root = this.folders.list().find((folder) => folder.id === rootFolderId);
      if (!root) throw new Blocked(['That music folder is no longer in the list.']);
      if (artist.path && isInside(artist.path, root.path)) return;
      const name = artistFolder(this.db, artist, root) ?? safeName(artist.name);
      this.db.update(musicArtists).set({ path: path.join(root.path, name) }).where(eq(musicArtists.id, artist.id)).run();
    });
  }

  /** Files of an artist in each music folder. */
  filesIn(artist: MusicArtist): { id: number; path: string; files: number }[] {
    const files = this.db.select({ path: musicFiles.path }).from(musicFiles).where(eq(musicFiles.artistId, artist.id)).all();
    return this.folders.list().map((root) => ({ id: root.id, path: root.path, files: files.filter((file) => isInside(file.path, root.path)).length }));
  }
}
