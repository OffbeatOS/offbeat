import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { musicAlbums, musicFiles, musicTracks } from '../db/schema.js';
import type { SettingsStore } from '../settings/store.js';
import type { Metadata, MusicAlbum, MusicTrack } from './contracts.js';
import { matchTracks } from './match.js';
import { optionsForArtist } from './profiles.js';
import { asQuality, qualityRank } from './quality.js';
import { type FileFacts, factsOf, parseStoredTags } from './tags.js';

/** One edition of an album, to compare files with before choosing it. */
export interface Edition {
  releaseMbid: string;
  tracks: { title: string; medium: number; position: number; durationMs: number | null; recordingMbid: string | null }[];
}
/** The editions of a release group. Without it, only an edition named in the tags can be chosen. */
export type Editions = (releaseGroupMbid: string) => Promise<Edition[]>;

export const tracksOf = (db: Db, albumId: number): MusicTrack[] =>
  db.select().from(musicTracks).where(eq(musicTracks.albumId, albumId)).orderBy(musicTracks.medium, musicTracks.position).all();

/** How well files fill a track list: more pairs, then fewer tracks left without a file. */
export function fit(files: FileFacts[], tracks: Edition['tracks']): { matched: number; missing: number } {
  const matched = matchTracks(files, tracks).length;
  return { matched, missing: tracks.length - matched };
}
type Fit = ReturnType<typeof fit>;
const better = (a: Fit, b: Fit) => a.matched > b.matched || (a.matched === b.matched && a.missing < b.missing);

/**
 * Switches an album to the edition the files are, when they fit it better than
 * the one it has now. Answers with the tracks to use, and how to go back if
 * the files are not used after all.
 */
export async function fitEdition(
  metadata: Metadata,
  editions: Editions | undefined,
  album: MusicAlbum,
  tracks: MusicTrack[],
  files: FileFacts[],
  taggedRelease: string | null,
): Promise<{ tracks: MusicTrack[]; undo: () => Promise<void> }> {
  const stay = { tracks, undo: async () => undefined };
  const now = fit(files, tracks);
  if (tracks.length && now.missing === 0 && now.matched === files.length) return stay;
  let choice: string | null = null;
  if (editions) {
    let best = now;
    // The tagged edition first, so it wins a tie.
    const known = (await editions(album.mbid)).sort((a, b) => Number(b.releaseMbid === taggedRelease) - Number(a.releaseMbid === taggedRelease));
    for (const edition of known) {
      const that = fit(files, edition.tracks);
      if (!better(that, best)) continue;
      best = that;
      choice = edition.releaseMbid;
    }
  } else {
    choice = taggedRelease;
  }
  if (!choice || choice === album.releaseMbid) return stay;

  const previous = album.releaseMbid;
  const undo = async () => {
    if (previous) await metadata.useRelease(album.id, previous);
  };
  const changed = await metadata.useRelease(album.id, choice);
  if (better(fit(files, changed), now)) return { tracks: changed, undo };
  await undo();
  return stay;
}

/**
 * Puts files on an album and links them to its tracks. A track that has a file
 * keeps it, unless the new one is better. Reads the rows again, since time may
 * have passed since they were matched.
 */
export function linkFiles(db: Db, settings: SettingsStore, albumId: number, fileIds: number[]): number {
  return db.transaction((tx) => {
    const album = tx.select().from(musicAlbums).where(eq(musicAlbums.id, albumId)).get();
    if (!album) return 0;
    const options = optionsForArtist(tx as unknown as Db, settings, album.artistId);
    const files = [];
    for (let i = 0; i < fileIds.length; i += 500) {
      files.push(...tx.select().from(musicFiles).where(inArray(musicFiles.id, fileIds.slice(i, i + 500))).all());
    }
    const tracks = tracksOf(tx as unknown as Db, albumId);
    const linkedIds = tracks.map((t) => t.fileId).filter((id) => id !== null);
    const linked = new Map(
      (linkedIds.length ? tx.select().from(musicFiles).where(inArray(musicFiles.id, linkedIds)).all() : []).map((file) => [file.id, file]),
    );
    for (const file of files) {
      tx.update(musicFiles).set({ albumId, artistId: album.artistId }).where(eq(musicFiles.id, file.id)).run();
    }
    const waiting = files.filter((file) => !linked.has(file.id));
    let count = 0;
    for (const pair of matchTracks(waiting.map((file) => factsOf(parseStoredTags(file.tags), file.path)), tracks)) {
      const track = tracks[pair.track]!;
      const file = waiting[pair.file]!;
      const current = track.fileId === null ? undefined : linked.get(track.fileId);
      if (current && qualityRank(asQuality(file.quality), options) <= qualityRank(asQuality(current.quality), options)) continue;
      tx.update(musicTracks).set({ fileId: file.id }).where(eq(musicTracks.id, track.id)).run();
      count++;
    }
    return count;
  });
}
