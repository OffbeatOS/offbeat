import type { FileFacts } from './tags.js';
import { similarity } from './text.js';

export interface TrackFacts {
  title: string;
  medium: number;
  position: number;
  durationMs: number | null;
  recordingMbid: string | null;
}

export interface Pair {
  file: number;
  track: number;
  /** How the file was recognised. `position` means only its number (and length) fit. */
  by: 'recording' | 'title' | 'position';
}

const CLOSE_MS = 10_000;
const VERY_CLOSE_MS = 4_000;
const ALIKE = 0.6;
const VERY_ALIKE = 0.85;

/**
 * Pairs files with the tracks they are, best evidence first: the MusicBrainz
 * recording, then the number checked against the title or length, then the
 * title. Each file and track is used once; what does not fit is left out.
 */
export function matchTracks(files: FileFacts[], tracks: TrackFacts[]): Pair[] {
  const media = new Set(tracks.map((t) => t.medium)).size;
  const scored: (Pair & { score: number })[] = [];
  files.forEach((file, f) => {
    tracks.forEach((track, t) => {
      const evidence = compare(file, track, media > 1 && isRunningNumber(file, tracks) ? t + 1 : null, media);
      if (evidence) scored.push({ file: f, track: t, ...evidence });
    });
  });
  scored.sort((a, b) => b.score - a.score || a.file - b.file || a.track - b.track);
  const usedFiles = new Set<number>();
  const usedTracks = new Set<number>();
  const pairs: Pair[] = [];
  for (const { file, track, by } of scored) {
    if (usedFiles.has(file) || usedTracks.has(track)) continue;
    usedFiles.add(file);
    usedTracks.add(track);
    pairs.push({ file, track, by });
  }
  return pairs.sort((a, b) => a.track - b.track);
}

/** Some rips number a multi-disc album straight through instead of from 1 on each disc. */
function isRunningNumber(file: FileFacts, tracks: TrackFacts[]): boolean {
  if (file.track === null) return false;
  if (file.disc === null) return true;
  return !tracks.some((t) => t.medium === file.disc && t.position === file.track);
}

function compare(file: FileFacts, track: TrackFacts, running: number | null, media: number): { by: Pair['by']; score: number } | null {
  const apart = file.durationMs !== null && track.durationMs !== null ? Math.abs(file.durationMs - track.durationMs) : null;
  const nearness = apart === null ? 0 : 5 * (1 - Math.min(1, apart / 30_000));
  const disc = file.disc ?? (media === 1 ? track.medium : null);
  // A single-disc album is often tagged with whatever disc number the set had.
  const sameDisc = media === 1 || disc === track.medium;
  const inPlace = file.track !== null && ((sameDisc && file.track === track.position) || running === file.track);

  if (file.recordingMbid && file.recordingMbid === track.recordingMbid) return { by: 'recording', score: 100 + nearness + (inPlace ? 10 : 0) };
  const alike = similarity(file.title, track.title);
  if (inPlace) {
    if (alike >= ALIKE) return { by: 'title', score: 65 + 20 * alike + nearness };
    if (apart !== null && apart <= VERY_CLOSE_MS) return { by: 'position', score: 40 + nearness };
    return null;
  }
  if (alike >= VERY_ALIKE && (apart === null || apart <= CLOSE_MS)) return { by: 'title', score: 45 + 20 * alike + nearness };
  if (alike === 1) return { by: 'title', score: 30 + nearness };
  return null;
}
