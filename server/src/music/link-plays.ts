import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { musicAlbums, musicArtists, musicFiles, musicTracks, plays } from '../db/schema.js';
import { mimeTypeFor } from '../library/music-files.js';

const nameKey = (artist: string, album: string, title: string) => JSON.stringify([artist, album, title]);

/**
 * Plays whose file is not known (`track_file_id` 0) get the library's file for
 * the same recording, or else the same artist, album, and title, so History
 * can play them. Answers with how many were linked.
 */
export function linkPlays(db: Db): number {
  const loose = db
    .selectDistinct({ recordingMbid: plays.recordingMbid, artist: plays.artistName, album: plays.albumTitle, albumMbid: plays.albumMbid, title: plays.title })
    .from(plays)
    .where(eq(plays.trackFileId, 0))
    .all();
  if (!loose.length) return 0;

  const tracks = db
    .select({
      fileId: musicFiles.id,
      path: musicFiles.path,
      codec: musicFiles.codec,
      recordingMbid: musicTracks.recordingMbid,
      title: musicTracks.title,
      album: musicAlbums.title,
      albumMbid: musicAlbums.mbid,
      artist: musicArtists.name,
    })
    .from(musicTracks)
    .innerJoin(musicFiles, eq(musicTracks.fileId, musicFiles.id))
    .innerJoin(musicAlbums, eq(musicTracks.albumId, musicAlbums.id))
    .innerJoin(musicArtists, eq(musicAlbums.artistId, musicArtists.id))
    .where(isNotNull(musicTracks.fileId))
    .all();
  type Track = (typeof tracks)[number];
  const byRecording = new Map<string, Track[]>();
  const byName = new Map<string, Track>();
  for (const track of tracks) {
    if (track.recordingMbid) byRecording.set(track.recordingMbid, [...(byRecording.get(track.recordingMbid) ?? []), track]);
    const name = nameKey(track.artist, track.album, track.title);
    if (!byName.has(name)) byName.set(name, track);
  }

  return db.transaction((tx) => {
    let linked = 0;
    for (const play of loose) {
      const same = play.recordingMbid ? (byRecording.get(play.recordingMbid) ?? []) : [];
      // A recording can be on several albums: the one it was played from first.
      const track = same.find((t) => t.albumMbid === play.albumMbid) ?? same[0] ?? byName.get(nameKey(play.artist, play.album, play.title));
      if (!track) continue;
      const rows = tx
        .select({ id: plays.id, recordingMbid: plays.recordingMbid })
        .from(plays)
        .where(and(eq(plays.trackFileId, 0), eq(plays.artistName, play.artist), eq(plays.albumTitle, play.album), eq(plays.title, play.title)))
        .all()
        .filter((row) => row.recordingMbid === play.recordingMbid);
      const change = { trackFileId: track.fileId, mimeType: mimeTypeFor(track) };
      for (let i = 0; i < rows.length; i += 500) {
        tx.update(plays).set(change).where(inArray(plays.id, rows.slice(i, i + 500).map((row) => row.id))).run();
      }
      linked += rows.length;
    }
    return linked;
  });
}
