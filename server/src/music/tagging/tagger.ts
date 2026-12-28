import type { TagChoices, TagPlan } from '@offbeat/shared';
import { eq, inArray } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { access, constants, lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../../db/index.js';
import { musicAlbums, musicArtists, musicFiles } from '../../db/schema.js';
import { tracksOf } from '../albums.js';
import { Blocked, type FileChanges, type Step } from '../changes.js';
import type { MusicFile } from '../contracts.js';
import { type Progress, aboutOneFile } from '../file-job.js';
import { albumFolder } from '../groups.js';
import { exists, tempName } from '../moves.js';
import { errorCode, isInside } from '../paths.js';
import type { RecycleFolder } from '../recycle-folder.js';
import { type Target, filesOf } from '../removing.js';
import { type RootFolder, type RootFolders, freeBytes } from '../root-folders.js';
import type { AudioInfo } from '../tags.js';
import { type FetchCover, coverIn, findCover } from './cover.js';
import { type Cover, type Field, type Known, Unusual, type Values, asJson, editFor } from './fields.js';
import { type Stamp, canTag, inspect, writeTagged } from './write.js';

/** Left free on the disk after every file. */
const SPARE_BYTES = 100 * 1024 * 1024;
/** Files looked at together. Disks and network shares slow down with more. */
const AT_ONCE = 4;

const LABELS: Record<Field, string> = {
  title: 'Title',
  artist: 'Artist',
  albumArtist: 'Album artist',
  album: 'Album',
  track: 'Track',
  trackTotal: 'Tracks on the disc',
  disc: 'Disc',
  discTotal: 'Discs',
  date: 'Date',
  recordingMbid: 'MusicBrainz recording',
  releaseMbid: 'MusicBrainz release',
  releaseGroupMbid: 'MusicBrainz release group',
  artistMbid: 'MusicBrainz artist',
  albumArtistMbid: 'MusicBrainz album artist',
  releaseTrackMbid: 'MusicBrainz release track',
};

interface Item {
  file: MusicFile;
  root: RootFolder;
  albumMbid: string;
  stamp: Stamp;
  set: Values;
  /** It has no picture and is to get one, if there is one. */
  needsCover: boolean;
  changes: TagPlan['files'][number]['changes'];
  problem: string | null;
}

/** Makes files say what the library knows about them. */
export class Tagger {
  constructor(
    private readonly db: Db,
    private readonly folders: RootFolders,
    private readonly changes: FileChanges,
    private readonly recycleFolder: RecycleFolder,
    private readonly fetchCover: FetchCover,
  ) {}

  /** What writing would change. Nothing on disk is touched, and nothing is fetched. */
  async preview(target: Target, choices: TagChoices): Promise<TagPlan> {
    return this.view(await this.plan(target, choices), choices);
  }

  /**
   * Writes as previewed: `token` says which preview, and when files changed
   * since, nothing happens. Every file is a change of its own. It is written anew
   * and checked, then takes the place of the old one, which goes to the recycle folder. Files keep their ids,
   * so plays and queues still find them.
   */
  async write(target: Target, token: string, choices: TagChoices, progress: Progress): Promise<void> {
    const items = await this.changes.exclusive(async () => {
      const now = await this.plan(target, choices);
      if (this.view(now, choices).token !== token) throw new Blocked(['The files have changed since this preview. Look at the new one first.']);
      return now.filter((item) => item.problem || item.changes.length);
    });
    progress.total(items.length);
    const covers = new Map<string, Cover | null>();
    for (const item of items) {
      if (progress.stopping()) return;
      if (item.problem) {
        progress.leave(item.file.path, item.problem);
        continue;
      }
      let cover: Cover | null = null;
      if (item.needsCover) {
        // Before the files are held, since it can take a while.
        const key = `${item.albumMbid} ${albumFolder(item.file.path)}`;
        if (!covers.has(key)) covers.set(key, await findCover(besides(item.file.path), item.albumMbid, this.fetchCover));
        cover = covers.get(key)!;
      }
      if (!cover && item.changes.every((change) => change.name === COVER)) {
        progress.leave(item.file.path, 'There is no cover for it to be found.');
        continue;
      }
      try {
        await this.changes.exclusive(() => this.writeOne(item, cover, choices.clear));
        progress.done(1);
      } catch (error) {
        const reason = error instanceof Unusual ? error.message : aboutOneFile(error);
        if (reason === null) throw error;
        progress.leave(item.file.path, reason);
      }
    }
  }

  // Internals -----------------------------------------------------------------

  private async writeOne({ file, root, stamp, set }: Item, cover: Cover | null, clear: boolean): Promise<void> {
    const row = this.db.select().from(musicFiles).where(eq(musicFiles.id, file.id)).get();
    // Imports, scans, and people go on in between.
    if (row?.path !== file.path || row.albumId !== file.albumId) throw new Unusual('It changed meanwhile, so it was left alone.');
    const folder = path.dirname(file.path);
    const free = await freeBytes(folder);
    if (free !== null && free < stamp.size + (cover?.body.length ?? 0) + SPARE_BYTES) throw new Blocked([`There is no room left in ${root.path}. Files that were not written yet are as they were.`]);
    const recycled = await this.recycleFolder.move(file.path, new Set());
    if (!recycled) throw new Unusual('It is in no music folder, so it was left alone.');
    const temp = path.join(folder, tempName());
    const steps: Step[] = [recycled, { do: 'move', from: temp, to: file.path, within: root.path }];
    let info: AudioInfo;
    await this.changes.run(
      steps,
      async () => {
        const now = await lstat(file.path);
        return () => {
          const { tags, ...sound } = info;
          const { changes } = this.db
            .update(musicFiles)
            .set({ size: now.size, modifiedAt: Math.trunc(now.mtimeMs), ...sound, quality: file.quality, tags: JSON.stringify(tags) })
            .where(eq(musicFiles.id, file.id))
            .run();
          if (!changes) throw new Unusual('It was removed from the library meanwhile, so it was left alone.');
        };
      },
      async () => {
        info = await writeTagged(file.path, temp, { set, cover, clear }, stamp);
      },
    );
  }

  private async plan(target: Target, { cover, clear }: TagChoices): Promise<Item[]> {
    const roots = this.folders.list();
    const files = filesOf(this.db, target).filter((file) => file.albumId !== null);
    const known = this.known(files);
    const items: Item[] = [];
    const queue = files.values();
    const worker = async () => {
      for (const file of queue) {
        const root = roots.find((folder) => isInside(file.path, folder.path));
        const about = known(file);
        if (!root || !about) continue;
        const item: Item = { file, root, albumMbid: about.album.mbid, stamp: { size: file.size, modifiedAt: file.modifiedAt }, set: {}, needsCover: false, changes: [], problem: null };
        items.push(item);
        try {
          await this.look(item, about, { cover, clear });
        } catch (error) {
          if (error instanceof Unusual) item.problem = error.message;
          else if (errorCode(error)) item.problem = 'Offbeat cannot read it now. Check that its disk is mounted, and the folder permissions for PUID and PGID.';
          else throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return items.sort((a, b) => (a.file.path < b.file.path ? -1 : 1));
  }

  /** Works out what changes in one file. Throws Unusual when it is better left alone. */
  private async look(item: Item, about: Known, { cover, clear }: TagChoices): Promise<void> {
    const { file } = item;
    if (!canTag(file.path)) throw new Unusual('Offbeat can write tags to FLAC and MP3 files only, so it is left alone.');
    if (!(await exists(file.path))) throw new Unusual('This file is not there now. Scan your music folders first.');
    if (!(await isWritable(file.path))) throw new Unusual('It is read-only, so it is left alone.');
    const layout = await inspect(file.path);
    if (layout.size !== file.size || layout.modifiedAt !== file.modifiedAt) throw new Unusual('It changed since the last scan. Scan your music folders first.');
    item.set = editFor(layout, about);
    for (const [field, value] of Object.entries(item.set) as [Field, string[]][]) item.changes.push({ name: LABELS[field], from: layout.values[field]?.join('; ') ?? null, to: value.join('; ') || null });
    if (clear) for (const { name, value } of layout.others) item.changes.push({ name, from: value ?? null, to: null });
    if (cover && !layout.pictures.length) {
      const beside = await coverIn(besides(file.path));
      item.needsCover = true;
      item.changes.push({ name: COVER, from: null, to: beside ? path.basename(beside) : 'From the Cover Art Archive, if it has one' });
    }
    const conflict = clear ? null : layout.conflict(item.set);
    if (conflict) throw new Unusual(conflict);
  }

  /** What the library knows about these files, with the albums read once. */
  private known(files: MusicFile[]): (file: MusicFile) => Known | null {
    const ids = [...new Set(files.map((file) => file.albumId!))];
    const albums = new Map<number, Omit<Known, 'track' | 'tracks'> & { tracks: ReturnType<typeof tracksOf> }>();
    for (let i = 0; i < ids.length; i += 500) {
      const rows = this.db.select().from(musicAlbums).innerJoin(musicArtists, eq(musicArtists.id, musicAlbums.artistId)).where(inArray(musicAlbums.id, ids.slice(i, i + 500))).all();
      for (const row of rows) albums.set(row.music_albums.id, { album: row.music_albums, artist: row.music_artists, tracks: tracksOf(this.db, row.music_albums.id) });
    }
    return (file) => {
      const about = albums.get(file.albumId!);
      return about ? { ...about, track: about.tracks.find((track) => track.fileId === file.id) ?? null } : null;
    };
  }

  private view(items: Item[], choices: TagChoices): TagPlan {
    const shown = items.filter((item) => item.problem || item.changes.length);
    const writing = shown.filter((item) => !item.problem);
    const token = createHash('sha256')
      .update(asJson([choices.cover, choices.clear, items.map((item) => [item.file.id, item.file.path, item.stamp, item.set, item.changes, item.problem])]))
      .digest('hex');
    return {
      ...choices,
      token,
      files: shown.map((item) => ({
        id: item.file.id,
        path: path.relative(item.root.path, item.file.path).split(path.sep).join('/'),
        changes: item.problem ? [] : item.changes,
        problem: item.problem,
      })),
      unchanged: items.length - shown.length,
      bytes: writing.reduce((sum, item) => sum + item.stamp.size, 0),
      recycleFolders: [...new Set(writing.map((item) => this.recycleFolder.of(item.root)))],
    };
  }
}

const COVER = 'Cover';
const besides = (file: string) => [path.dirname(file), albumFolder(file)];

/** Whoever made a file read-only did not want it changed, also when the folder would allow swapping it. */
async function isWritable(file: string): Promise<boolean> {
  if (((await stat(file)).mode & 0o222) === 0) return false;
  return access(file, constants.W_OK).then(
    () => true,
    () => false,
  );
}
