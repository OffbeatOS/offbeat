import type { ReleaseQuality } from '@offbeat/shared';
import path from 'node:path';
import { type IFormat, parseFile } from 'music-metadata';
import { z } from 'zod';
import { errorCode } from './paths.js';

export const AUDIO_EXTENSIONS = new Set(
  ['.flac', '.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.oga', '.opus', '.wav', '.aif', '.aiff', '.wma', '.ape', '.wv', '.dsf', '.dff'],
);
/** `._name` files are leftovers from macOS, not music. */
export const isAudio = (name: string) => AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase()) && !name.startsWith('._');

const text = z.string().nullable().catch(null).default(null);
const number = z.number().nullable().catch(null).default(null);

/** `music_files.tags`: what a file says about itself. */
export const storedTagsSchema = z.object({
  artist: text,
  albumArtist: text,
  album: text,
  title: text,
  year: number,
  track: number,
  trackTotal: number,
  disc: number,
  discTotal: number,
  compilation: z.boolean().catch(false).default(false),
  durationMs: number,
  recordingMbid: text,
  releaseMbid: text,
  releaseGroupMbid: text,
  /** False when the file is broken, or not what its extension says. */
  readable: z.boolean().catch(true).default(true),
  /** When matching last found nothing (ms), so scheduled scans do not ask again every time. */
  triedAt: number,
});
export type FileTags = z.infer<typeof storedTagsSchema>;

export const NO_TAGS: FileTags = storedTagsSchema.parse({});

export function parseStoredTags(json: string): FileTags {
  try {
    return storedTagsSchema.parse(JSON.parse(json));
  } catch {
    return NO_TAGS;
  }
}

export interface AudioInfo {
  tags: FileTags;
  quality: ReleaseQuality;
  codec: string | null;
  /** Bits per second. */
  bitrate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  channels: number | null;
}

const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const mbid = (value: string | undefined) => {
  const id = value?.trim().toLowerCase() ?? '';
  return MBID.test(id) ? id : null;
};
const clean = (value: string | undefined) => value?.replace(/\0/g, '').trim().slice(0, 500) || null;
const whole = (value: number | undefined) => (value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : null);

/**
 * Reads a file's tags and sound details. A file that is not valid audio gives
 * `readable: false`; trouble with the disk throws, since that says nothing about the file.
 */
export async function readAudio(file: string): Promise<AudioInfo> {
  let parsed;
  try {
    parsed = await parseFile(file, { skipCovers: true });
  } catch (error) {
    if (/^E[A-Z0-9]+$/.test(errorCode(error) ?? '')) throw error;
    return { tags: { ...NO_TAGS, readable: false }, quality: 'unknown', codec: null, bitrate: null, sampleRate: null, bitDepth: null, channels: null };
  }
  const { common, format } = parsed;
  const seconds = format.duration;
  return {
    tags: {
      artist: clean(common.artist),
      albumArtist: clean(common.albumArtist),
      album: clean(common.album),
      title: clean(common.title),
      year: whole(common.originalYear ?? common.year),
      track: whole(common.trackNumber),
      trackTotal: whole(common.trackTotal),
      disc: whole(common.discNumber),
      discTotal: whole(common.discTotal),
      compilation: common.compilation === true,
      durationMs: seconds ? whole(seconds * 1000) : null,
      recordingMbid: mbid(common.mbRecordingId),
      releaseMbid: mbid(common.mbReleaseId),
      releaseGroupMbid: mbid(common.mbReleaseGroupId),
      // An empty or cut-off file can parse without holding any sound.
      readable: !!(format.codec || format.sampleRate || seconds),
      triedAt: null,
    },
    quality: qualityFrom(format),
    codec: clean(format.codec),
    bitrate: whole(format.bitrate),
    sampleRate: whole(format.sampleRate),
    bitDepth: whole(format.bitsPerSample),
    channels: whole(format.numberOfChannels),
  };
}

/** The quality of real audio, in the same words releases are judged by. */
export function qualityFrom(
  format: Pick<IFormat, 'lossless' | 'codec' | 'codecProfile' | 'bitrate' | 'sampleRate' | 'bitsPerSample'>,
): ReleaseQuality {
  const codec = format.codec?.toLowerCase() ?? '';
  if (format.lossless || /flac|alac|pcm|dsd|monkey|wavpack/.test(codec)) {
    return (format.bitsPerSample ?? 0) > 16 || (format.sampleRate ?? 0) > 48_000 ? 'lossless-hires' : 'lossless';
  }
  if (/mpeg 1 layer 3|mpeg 2 layer 3|layer 3|mp3/.test(codec)) {
    const kbps = (format.bitrate ?? 0) / 1000;
    const profile = format.codecProfile ?? '';
    if (kbps >= 315) return 'mp3-320';
    if (profile === 'V0' || (/^V(BR|10)$/.test(profile) && kbps >= 225)) return 'mp3-v0';
    return 'lossy';
  }
  return codec ? 'lossy' : 'unknown';
}

/** What is known about a file for matching it to a track. */
export interface FileFacts {
  title: string | null;
  disc: number | null;
  track: number | null;
  durationMs: number | null;
  recordingMbid: string | null;
}

/** Folders holding one disc of an album: "CD1", "Disc 2", "Disk 03 - Live". */
const DISC_FOLDER = /^(?:cd|disc|disk|disque)[\s._-]*(\d{1,2})(?!\d)/i;
export const discOfFolder = (name: string): number | null => Number(DISC_FOLDER.exec(name)?.[1] ?? 0) || null;

/** Disc, track number, and title from a file name, for files without tags. */
export function fromFileName(file: string): { disc: number | null; track: number | null; title: string } {
  const name = path
    .basename(file, path.extname(file))
    .replace(/_/g, ' ')
    .trim();
  const discTrack = /^(\d{1,2})\s*[-.]\s*(\d{1,3})(?!\d)[\s.-]+(.+)$/.exec(name);
  if (discTrack) return { disc: Number(discTrack[1]), track: Number(discTrack[2]), title: discTrack[3]!.trim() };
  const numbered = /^(\d{1,3})[\s.-]+(.+)$/.exec(name) ?? /^.* - (\d{1,3})(?: - |\. ?)(.+)$/.exec(name);
  if (!numbered) return { disc: null, track: null, title: name };
  const n = Number(numbered[1]);
  const title = numbered[2]!.trim();
  // "203" is disc 2, track 3.
  if (numbered[1]!.length === 3 && n > 100 && n % 100 > 0) return { disc: Math.floor(n / 100), track: n % 100, title };
  return { disc: null, track: n || null, title };
}

/** Tags first, then what the file's name and folder say. */
export function factsOf(tags: FileTags, file: string): FileFacts {
  const name = fromFileName(file);
  return {
    title: tags.title ?? name.title,
    disc: tags.disc ?? discOfFolder(path.basename(path.dirname(file))) ?? (tags.track ? null : name.disc),
    track: tags.track ?? name.track,
    durationMs: tags.durationMs,
    recordingMbid: tags.recordingMbid,
  };
}
