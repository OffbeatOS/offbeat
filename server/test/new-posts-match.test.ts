import { describe, expect, it } from 'vitest';
import type { AlbumTarget } from '../src/finder/match.js';
import { match } from '../src/indexers/new-posts.js';
import type { IndexerPost } from '../src/indexers/source.js';

const album = (artist: string, title: string, year: number | null = null, aliases: string[] = []) => ({
  target: { artist, title, year, aliases, trackCount: null, durationMs: null } satisfies AlbumTarget,
});
const post = (title: string): IndexerPost => ({
  source: 's', indexerKey: 's', indexer: 'S', priority: 25, guid: title, title, protocol: 'usenet', sizeBytes: null, postedAt: null, ageDays: null, seeders: null, downloadUrl: null,
});
const found = (titles: string[], albums: ReturnType<typeof album>[]) =>
  match(titles.map(post), albums).map((m) => [m.album.target.title, m.posts.map((p) => p.title)]);

describe('matching new posts to wanted albums', () => {
  it('finds albums by accents, aliases, subtitles, self-titles, and Various Artists', () => {
    const wanted = [
      album('Sigur Rós', 'Ágætis byrjun', 1999),
      album('Prince', 'Sign o’ the Times', 1987, ['The Artist']),
      album('X', 'Long Name: A Story (Original Score)'),
      album('Portishead', 'Portishead', 1997),
      album('Various Artists', 'Pulp Fiction', 1994),
      album('The The', 'Soul Mining', 1983),
    ];
    const titles = [
      'Sigur_Ros-Agaetis_Byrjun-CD-FLAC-1999-GRP',
      'The Artist - Sign O The Times (1987) FLAC',
      'X - Long Name FLAC',
      'Portishead (1997) FLAC',
      'VA - Pulp Fiction (1994) FLAC',
      'The The - Soul Mining (1983) MP3 320',
    ];
    expect(found(titles, wanted)).toEqual(wanted.map((w, i) => [w.target.title, [titles[i]]]));
  });

  it('gives a post to the one album that fits best when names are shared', () => {
    expect(found(['Artist - Name (2003) FLAC'], [album('Artist', 'Name', 1990), album('Artist', 'Name', 2003)])).toEqual([['Name', ['Artist - Name (2003) FLAC']]]);
    expect(match([post('Artist - Name (2003) FLAC')], [album('Artist', 'Name', 1990), album('Artist', 'Name', 2003)])[0]!.album.target.year).toBe(2003);
  });

  it('ignores titles without letters, and stays quick with a large library', () => {
    const wanted = [album('!!!', '!!!'), ...Array.from({ length: 20_000 }, (_, i) => album(`Artist ${i}`, `Record number ${i}`))];
    const started = performance.now();
    const titles = Array.from({ length: 500 }, (_, i) => `Artist ${i} - Record number ${i} FLAC`);
    expect(found(titles, wanted)).toHaveLength(500);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
