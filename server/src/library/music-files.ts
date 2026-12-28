import { eq } from 'drizzle-orm';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { musicFiles, rootFolders } from '../db/schema.js';
import { isInside, reasonFor } from '../music/paths.js';

/** A file in the library that can be read: its real path, checked to be inside a root folder. */
export interface LocalTrackFile {
  trackFileId: number;
  path: string;
  size: number;
  mimeType: string;
}

/** A file Offbeat cannot serve. The message is written for the person who has to fix it. */
export class MusicFileError extends Error {}

/**
 * Reading audio from the root folders. Only a `music_files` id ever picks a
 * file, never a path from a request, and the file's real path must be inside
 * a root folder, so a link cannot lead out of one.
 */
export class MusicFiles {
  constructor(private readonly db: Db) {}

  async file(trackFileId: number): Promise<LocalTrackFile> {
    const row = this.db.select().from(musicFiles).where(eq(musicFiles.id, trackFileId)).get();
    if (!row) throw new MusicFileError('Offbeat has no such file. It may have been replaced or removed.');
    const root = this.db.select().from(rootFolders).all().find((folder) => isInside(row.path, folder.path));
    if (!root) throw new MusicFileError('That file is outside the music folders');
    let real: string;
    let realRoot: string;
    try {
      [real, realRoot] = await Promise.all([realpath(row.path), realpath(root.path)]);
    } catch (error) {
      throw new MusicFileError(reasonFor(error));
    }
    if (!isInside(real, realRoot)) throw new MusicFileError('That file is outside the music folders');
    return { trackFileId, path: real, size: row.size, mimeType: mimeTypeFor(row) };
  }
}

/**
 * A track file's media type, from its extension and codec, for the
 * browser's canPlayType: it plays what it can directly, and the rest is
 * transcoded. Formats no browser plays still get a type, so they are asked
 * for transcoded.
 */
export function mimeTypeFor(file: { path: string; codec?: string | null; mediaInfo?: { audioCodec?: string | null } | null }): string {
  const extension = path.posix.extname(file.path.replace(/\\/g, '/')).toLowerCase();
  const codec = (file.codec ?? file.mediaInfo?.audioCodec ?? '').toLowerCase();
  switch (extension) {
    case '.flac':
      return 'audio/flac';
    case '.mp3':
      return 'audio/mpeg';
    case '.aac':
      return 'audio/aac';
    case '.m4a':
    case '.m4b':
    case '.mp4':
      return codec.includes('alac') ? 'audio/mp4; codecs="alac"' : 'audio/mp4; codecs="mp4a.40.2"';
    case '.opus':
      return 'audio/ogg; codecs="opus"';
    case '.ogg':
    case '.oga':
      return codec.includes('opus') ? 'audio/ogg; codecs="opus"' : 'audio/ogg; codecs="vorbis"';
    case '.wav':
      return 'audio/wav';
    case '.aif':
    case '.aiff':
      return 'audio/aiff';
    case '.wma':
      return 'audio/x-ms-wma';
    case '.ape':
      return 'audio/x-ape';
    case '.wv':
      return 'audio/x-wavpack';
    default:
      return 'application/octet-stream';
  }
}
