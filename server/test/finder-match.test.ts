import { describe, expect, it } from 'vitest';
import { type AlbumTarget, byPreference, judge, qualityOf, searchQueries } from '../src/finder/match.js';

const album = (over: Partial<AlbumTarget> = {}): AlbumTarget => ({
  artist: 'Massive Attack',
  aliases: [],
  title: 'Blue Lines',
  year: 1991,
  trackCount: 9,
  durationMs: 45 * 60_000,
  ...over,
});
const MB = 1024 * 1024;
const check = (target: AlbumTarget, title: string, over: { sizeBytes?: number | null; seeders?: number | null } = {}) =>
  judge(target, { title, sizeBytes: null, protocol: 'torrent', seeders: 5, ...over });

describe('what to search for', () => {
  it('tries plain spellings first, then as written, then other names', () => {
    expect(searchQueries(album({ artist: 'Sigur Rós', title: 'Ágætis byrjun', aliases: ['Victory Rose'] }))).toEqual([
      'sigur ros agaetis byrjun',
      'sigur rós ágætis byrjun',
      'victory rose agaetis byrjun',
    ]);
  });

  it('drops parentheses and subtitles as further tries', () => {
    const queries = searchQueries(album({ artist: 'X', title: 'Long Name: A Story (Original Score)' }));
    expect(queries.slice(0, 3)).toEqual(['x long name a story original score', 'x long name a story', 'x long name']);
  });

  it('searches a self-titled album by year', () => {
    expect(searchQueries(album({ artist: 'Portishead', title: 'Portishead', year: 1997 }))[0]).toBe('portishead 1997');
  });

  it('keeps other scripts intact', () => {
    expect(searchQueries(album({ artist: 'ゲーム', title: 'がんばれ' }))[0]).toBe('ゲーム がんばれ');
  });

  it('leaves Various Artists out of the words', () => {
    expect(searchQueries(album({ artist: 'Various Artists', title: 'Pulp Fiction' }))).toEqual(['pulp fiction']);
  });
});

describe('accepts the album however it is named', () => {
  it.each([
    'Massive Attack - Blue Lines (1991) [FLAC]',
    'Massive_Attack-Blue_Lines-CD-FLAC-1991-GRP',
    'Massive.Attack.Blue.Lines.2012.Remastered.24bit.96kHz.FLAC',
    'massive attack blue lines mp3 320',
    'Massive Attack - Blue Lines 2CD (1991) FLAC',
    'Massive Attack - Blue Lines CD FLAC 1991',
  ])('%s', (title) => {
    expect(check(album(), title)).toMatchObject({ accepted: true });
  });

  it.each([
    'Massive Attack - Blue Lines (1991) (FLAC) {WBRCD1001} [SomeGroup]',
    'Massive Attack-Blue Lines-(WBRCD1001)-CD-FLAC-1991-GRP',
    'Massive Attack / Blue Lines [1991, Trip-Hop, FLAC (tracks+.cue), lossless]',
    '(Trip-Hop, Downtempo) [CD] Massive Attack - Blue Lines - 1991, FLAC (image+.cue), lossless',
  ])('is sure of it with notes around the name: %s', (title) => {
    expect(check(album(), title).confidence).toBeGreaterThanOrEqual(80);
  });

  it('matches accents, ampersands, apostrophes, and articles either way', () => {
    expect(check(album({ artist: 'Björk', title: 'Homogénic', year: 1997 }), 'Bjork-Homogenic-1997-FLAC').accepted).toBe(true);
    expect(check(album({ artist: 'Simon & Garfunkel', title: 'Bookends', year: 1968 }), 'Simon and Garfunkel - Bookends').accepted).toBe(true);
    expect(check(album({ artist: "Guns N' Roses", title: 'Appetite for Destruction', year: 1987 }), 'Guns.N.Roses.Appetite.For.Destruction.FLAC').accepted).toBe(true);
    expect(check(album({ artist: 'The Cure', title: 'The Head on the Door', year: 1985 }), 'Cure - Head On The Door [1985]').accepted).toBe(true);
    expect(check(album({ artist: 'The The', title: 'Soul Mining', year: 1983 }), 'The The - Soul Mining (1983)').accepted).toBe(true);
  });

  it('knows an artist by their other names, and says so', () => {
    const verdict = check(album({ artist: 'Ye', aliases: ['Kanye West'], title: 'Graduation', year: 2007 }), 'Kanye West - Graduation (2007) FLAC');
    expect(verdict.accepted).toBe(true);
    expect(verdict.reasons).toContain('Listed under another name for the artist');
  });

  it('is not confused by a year for a title', () => {
    expect(check(album({ artist: 'Taylor Swift', title: '1989', year: 2014 }), 'Taylor Swift - 1989 (2014) [FLAC]').accepted).toBe(true);
  });

  it('accepts without any track lengths, whatever the size', () => {
    expect(check(album({ durationMs: null, trackCount: null }), 'Massive Attack - Blue Lines FLAC', { sizeBytes: 300 * MB }).accepted).toBe(true);
  });

  it('finds a self-titled album by its year', () => {
    const target = album({ artist: 'Portishead', title: 'Portishead', year: 1997 });
    expect(check(target, 'Portishead - Portishead (1997) FLAC').accepted).toBe(true);
    expect(check(target, 'Portishead (1997) FLAC').accepted).toBe(true);
    expect(check(target, 'Portishead - Dummy (1994) FLAC').accepted).toBe(false);
    expect(check(target, 'Portishead FLAC').accepted).toBe(false);
  });
});

describe('notes in brackets', () => {
  const blue = album({ artist: 'Joni Mitchell', title: 'Blue', year: 1971 });
  it.each([
    'Joni Mitchell - Blue (1971) & Hejira (1976) [FLAC]',
    'Joni Mitchell - (1971) Blue Lines [FLAC]',
    'Joni Mitchell - [1971] Hejira Blue [FLAC]',
    'Joni Mitchell - Blue (1999) [Hejira] FLAC',
    'Joni Mitchell - Blue [Hejira] FLAC',
    'Joni Mitchell - Blue (1971) [Live] FLAC',
    'Joni Mitchell - Blue (1971) [Tribute] FLAC',
  ])('never make another album a sure match: %s', (title) => {
    expect(check(blue, title).confidence).toBeLessThan(80);
  });
});

describe('rejects what is not the album, and says why', () => {
  it.each([
    ['Joni Mitchell - Blue Lines FLAC', 'A different artist'],
    ['Massive Attack - Mezzanine (1998) FLAC', 'A different album'],
    ['Massive Attack Discography incl Blue Lines FLAC', 'A collection, not this album on its own'],
    ['Massive Attack - Blue Lines Live 1991 FLAC', 'A live recording'],
    ['Massive Attack - Blue Lines CD1 (1991) FLAC', 'Only one disc of the album'],
    ['Massive Attack - Blue Lines (Disc 2) FLAC', 'Only one disc of the album'],
    ['Massive Attack - Blue Lines The Remixes', 'A remix release'],
    ['Massive.Attack.Blue.Lines.1080p.BluRay.x264', 'Not a music release'],
  ])('%s', (title, reason) => {
    expect(check(album(), title)).toMatchObject({ accepted: false, reasons: [reason] });
  });

  it('does not take a short title inside a longer one', () => {
    const blue = album({ artist: 'Joni Mitchell', title: 'Blue', year: 1971, durationMs: null });
    expect(check(blue, 'Joni Mitchell - Blue (1971) FLAC').accepted).toBe(true);
    expect(check(blue, 'Joni Mitchell - Blue Motel Room (1976) FLAC').accepted).toBe(false);
  });

  it('allows live and remix words the title itself has', () => {
    expect(check(album({ artist: 'Nirvana', title: 'MTV Unplugged in New York', year: 1994 }), 'Nirvana - MTV Unplugged In New York (1994) FLAC').accepted).toBe(true);
  });

  it('refuses a file too small for the album, and a torrent nobody shares', () => {
    expect(check(album(), 'Massive Attack - Blue Lines FLAC', { sizeBytes: 20 * MB }).reasons).toEqual(['Too small to be the whole album']);
    expect(check(album(), 'Massive Attack - Blue Lines FLAC', { seeders: 0 })).toMatchObject({ accepted: false });
  });
});

describe('order', () => {
  it('reads quality from the name', () => {
    expect(['X FLAC', 'X 24bit FLAC', 'X [FLAC 24-96]', 'X MP3 320', 'X V0', 'X MP3', 'X'].map(qualityOf)).toEqual([
      'lossless', 'lossless-hires', 'lossless-hires', 'mp3-320', 'mp3-v0', 'lossy', 'unknown',
    ]);
  });

  it('puts better sound first among sure matches, and rejected ones last', () => {
    const rank = ['Massive Attack - Blue Lines MP3 320', 'Massive Attack - Mezzanine FLAC', 'Massive Attack - Blue Lines FLAC']
      .map((title) => ({ title, seeders: 5, ...check(album(), title) }))
      .sort(byPreference)
      .map((r) => r.title);
    expect(rank).toEqual(['Massive Attack - Blue Lines FLAC', 'Massive Attack - Blue Lines MP3 320', 'Massive Attack - Mezzanine FLAC']);
  });
});
