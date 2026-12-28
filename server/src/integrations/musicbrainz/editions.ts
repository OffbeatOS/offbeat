/** One release of an album, as MusicBrainz lists it: which discs it has, without their tracks. */
export interface MbEdition {
  id: string;
  status: string | null;
  date: string | null;
  media: { format: string | null; trackCount: number }[];
}

const AUDIO_FORMAT = /\bCD\b|^Digital Media$/i;
const UNUSUAL_STATUS = new Set(['bootleg', 'pseudo-release', 'promotion', 'withdrawn', 'cancelled']);

export const editionTrackCount = (edition: MbEdition) => edition.media.reduce((sum, m) => sum + m.trackCount, 0);

/**
 * The edition whose track list stands for the album: official, on CD or
 * digital, with the most common number of tracks, and of those the earliest.
 * So bonus editions, box sets, and vinyl sides never set what "complete"
 * means. Each wish is dropped when no edition grants it.
 */
export function pickEdition(editions: MbEdition[]): MbEdition | null {
  let left = editions.filter((e) => editionTrackCount(e) > 0);
  const prefer = (wanted: (e: MbEdition) => boolean) => {
    const matching = left.filter(wanted);
    if (matching.length) left = matching;
  };
  prefer((e) => e.status?.toLowerCase() === 'official');
  prefer((e) => !UNUSUAL_STATUS.has(e.status?.toLowerCase() ?? ''));
  prefer((e) => e.media.every((m) => AUDIO_FORMAT.test(m.format ?? '')));

  left.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.id.localeCompare(b.id));
  const counts = new Map<number, number>();
  for (const edition of left) counts.set(editionTrackCount(edition), (counts.get(editionTrackCount(edition)) ?? 0) + 1);
  const common = Math.max(0, ...counts.values());
  return left.find((e) => counts.get(editionTrackCount(e)) === common) ?? null;
}
