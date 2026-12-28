import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { groupAlbums, hintFor } from '../src/music/groups.js';
import { type TrackFacts, matchTracks } from '../src/music/match.js';
import { type NameParts, namingExample, renderName, safeName, templateProblem } from '../src/music/naming.js';
import { DEFAULT_NAMING } from '../src/music/options.js';
import { mapPath } from '../src/music/paths.js';
import { qualityRank } from '../src/music/quality.js';
import { type FileFacts, NO_TAGS, factsOf, fromFileName, qualityFrom } from '../src/music/tags.js';
import { similarity } from '../src/music/text.js';

const parts: NameParts = { artist: 'NOFX', album: 'Punk in Drublic', year: 1994, disc: null, track: 1, title: 'Linoleum', quality: 'lossless' };
const render = (change: Partial<NameParts> = {}, template = DEFAULT_NAMING, ext = '.flac') => renderName(template, { ...parts, ...change }, ext).join('/');

describe('file names', () => {
  it('fills in the template, leaving out what is not known', () => {
    expect(render()).toBe('NOFX/Punk in Drublic (1994)/01 - Linoleum.flac');
    expect(namingExample(DEFAULT_NAMING)).toBe('NOFX/Punk in Drublic (1994)/01 - Linoleum.flac');
    expect(render({ year: null })).toBe('NOFX/Punk in Drublic/01 - Linoleum.flac');
    expect(render({ track: null })).toBe('NOFX/Punk in Drublic (1994)/Linoleum.flac');
    expect(render({ track: 12, disc: 2 })).toBe('NOFX/Punk in Drublic (1994)/212 - Linoleum.flac');
  });

  it('keeps discs apart when the template forgets them', () => {
    expect(render({ disc: 2 }, '{artist}/{album}/{track:00} {title}')).toBe('NOFX/Punk in Drublic/2-01 Linoleum.flac');
  });

  it.each([
    ['../../etc', 'passwd', '-..-etc/passwd (1994)'],
    ['..', '.', '_/(1994)'],
    ['C:\\Windows', 'a/b', 'C--Windows/a-b (1994)'],
    ['CON', 'x', '_CON/x (1994)'],
    ['What?', 'A: "B" <C>|*', "What/A - 'B' C- (1994)"],
    ['...And You', 'Dots...', 'And You/Dots... (1994)'],
  ])('is safe for %s / %s', (artist, album, expected) => {
    const out = render({ artist, album });
    expect(out).toBe(`${expected}/01 - Linoleum.flac`);
    expect(path.resolve('/music', out).startsWith(path.resolve('/music') + path.sep)).toBe(true);
  });

  it('never makes a name Windows reserves or trims', () => {
    for (const name of ['nul', 'NUL.txt', 'com1', 'LPT9.flac', 'aux.']) expect(safeName(name)).toMatch(/^_/);
    expect(safeName('Trailing. . ')).toBe('Trailing');
    expect(safeName('a\u0000b\nc')).toBe('abc');
    expect(safeName('\u202f...')).toBe('_');
  });

  it('keeps very long names within what disks allow, and the extension whole', () => {
    const long = render({ artist: 'a'.repeat(400), album: '\u97f3'.repeat(300), title: '\ud83c\udfb5'.repeat(200) });
    expect(long.length).toBeLessThanOrEqual(230);
    expect(long.endsWith('.flac')).toBe(true);
    for (const segment of long.split('/')) expect(Buffer.byteLength(segment)).toBeLessThanOrEqual(255);
    expect(long).not.toMatch(/\ufffd|[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it.each([
    ['{artist}/{album}/{title}', null],
    ['{artist}/{album} [{quality}]/{disc:00}-{track:000} {title}', null],
    ['/{artist}/{album}/{title}', 'empty'],
    ['{artist}//{album}/{title}', 'empty'],
    ['../{artist}/{album}/{title}', 'only dots'],
    ['{artist}\\{album}\\{title}', 'Use /'],
    ['{artist}/{album}/{nope}', '{nope}'],
    ['{artist}/{album}/{title:00}', 'zeros'],
    ['{artist}/{album}/song', '{track} or {title}'],
    ['{album}/{title}', '{artist} and {album}'],
    ['{artist}/{album}/{title}?', '?'],
    ['{artist}/{album}/{title', '{'],
  ])('judges the template %s', (template, problem) => {
    if (problem === null) expect(templateProblem(template)).toBeNull();
    else expect(templateProblem(template)).toContain(problem);
  });
});

describe('download paths', () => {
  const local = path.resolve('/downloads');
  it('maps SABnzbd paths, POSIX or Windows, and never outside the folder', () => {
    expect(mapPath('/data/complete/music/Album', { remote: '/data/complete', local })).toBe(path.join(local, 'music', 'Album'));
    expect(mapPath('D:\\Done\\Album', { remote: 'd:\\done\\', local })).toBe(path.join(local, 'Album'));
    expect(mapPath('/data/complete/../../etc', { remote: '/data/complete', local })).toBeNull();
    expect(mapPath('/data/completed/Album', { remote: '/data/complete', local })).toBeNull();
    expect(mapPath('/data/complete', { remote: '/data/complete', local })).toBeNull();
  });
});

describe('quality', () => {
  it('judges real audio in the words releases use', () => {
    const q = (f: object) => qualityFrom(f as never);
    expect(q({ lossless: true, codec: 'FLAC', bitsPerSample: 16, sampleRate: 44_100 })).toBe('lossless');
    expect(q({ lossless: true, codec: 'FLAC', bitsPerSample: 24, sampleRate: 48_000 })).toBe('lossless-hires');
    expect(q({ codec: 'MPEG 1 Layer 3', bitrate: 320_000, codecProfile: 'CBR' })).toBe('mp3-320');
    expect(q({ codec: 'MPEG 1 Layer 3', bitrate: 245_000, codecProfile: 'V0' })).toBe('mp3-v0');
    expect(q({ codec: 'MPEG 1 Layer 3', bitrate: 256_000, codecProfile: 'CBR' })).toBe('lossy');
    expect(q({ codec: 'Opus' })).toBe('lossy');
    expect(q({})).toBe('unknown');
  });

  it('ranks by the order chosen in Settings, and the rest below it', () => {
    const options = { qualities: ['mp3-320' as const, 'lossless' as const] };
    const order = (['unknown', 'lossless', 'lossy', 'mp3-320', 'lossless-hires'] as const).toSorted((a, b) => qualityRank(b, options) - qualityRank(a, options));
    expect(order).toEqual(['mp3-320', 'lossless', 'lossless-hires', 'lossy', 'unknown']);
  });
});

describe('matching files to tracks', () => {
  const track = (title: string, position: number, more: Partial<TrackFacts> = {}): TrackFacts => ({ title, position, medium: 1, durationMs: 180_000, recordingMbid: null, ...more });
  const file = (more: Partial<FileFacts>): FileFacts => ({ title: null, disc: null, track: null, durationMs: null, recordingMbid: null, ...more });
  const pairs = (files: FileFacts[], tracks: TrackFacts[]) => matchTracks(files, tracks).map((p) => [p.file, p.track, p.by]);

  it('trusts the recording id before anything else', () => {
    expect(pairs([file({ recordingMbid: 'b', track: 1, title: 'One' })], [track('One', 1, { recordingMbid: 'a' }), track('Two', 2, { recordingMbid: 'b' })])).toEqual([[0, 1, 'recording']]);
  });

  it('checks a track number against the title or length', () => {
    const tracks = [track('Alpha', 1), track('Beta', 2, { durationMs: 90_000 })];
    expect(pairs([file({ track: 2, title: 'beta!' })], tracks)).toEqual([[0, 1, 'title']]);
    expect(pairs([file({ track: 2, title: '???', durationMs: 91_000 })], tracks)).toEqual([[0, 1, 'position']]);
    expect(pairs([file({ track: 2, title: 'Something Else', durationMs: 300_000 })], tracks)).toEqual([]);
    // The number is wrong, the title is not.
    expect(pairs([file({ track: 2, title: 'Alpha', durationMs: 180_000 })], tracks)).toEqual([[0, 0, 'title']]);
  });

  it('keeps a live take apart from the studio one, and handles discs numbered straight through', () => {
    expect(pairs([file({ title: 'Song (Live)' }), file({ title: 'Song' })], [track('Song', 1), track('Song (Live)', 2)])).toEqual([[1, 0, 'title'], [0, 1, 'title']]);
    const two = [track('A', 1), track('B', 2), track('C', 1, { medium: 2 }), track('D', 2, { medium: 2 })];
    expect(pairs([file({ track: 3, durationMs: 180_000 }), file({ track: 1, disc: 1, durationMs: 180_000 })], two)).toEqual([[1, 0, 'position'], [0, 2, 'position']]);
  });

  it('reads numbers and titles from file names', () => {
    expect(fromFileName('/x/01 - Linoleum.flac')).toEqual({ disc: null, track: 1, title: 'Linoleum' });
    expect(fromFileName('/x/2-03 Dig.mp3')).toEqual({ disc: 2, track: 3, title: 'Dig' });
    expect(fromFileName('/x/203_Dig.mp3')).toEqual({ disc: 2, track: 3, title: 'Dig' });
    expect(fromFileName('/x/NOFX - Punk in Drublic - 07 - The Brews.mp3')).toEqual({ disc: null, track: 7, title: 'The Brews' });
    expect(fromFileName('/x/99 Luftballons.mp3')).toEqual({ disc: null, track: 99, title: 'Luftballons' });
    expect(factsOf(NO_TAGS, path.join('Album', 'CD2', '04 Dig.flac'))).toMatchObject({ disc: 2, track: 4, title: 'Dig' });
  });

  it('compares names the way people write them', () => {
    expect(similarity('Don\u2019t Stop', "Dont Stop")).toBe(1);
    expect(similarity('Bj\u00f6rk & Friends', 'Bjork and friends')).toBe(1);
    expect(similarity('Blue', 'Blue Lines')).toBeLessThan(0.7);
    expect(similarity('!!!', '!!!')).toBe(1);
    expect(similarity('', '')).toBe(0);
  });
});

describe('grouping files into albums', () => {
  const at = (file: string, tags: object = {}) => ({ path: path.resolve('/music', file), tags: { ...NO_TAGS, ...tags } });
  const names = (groups: { path: string }[][]) => groups.map((g) => g.map((f) => path.relative(path.resolve('/music'), f.path).replaceAll('\\', '/')));

  it('joins disc folders, and splits a folder of mixed albums', () => {
    expect(names(groupAlbums([at('A/X/CD1/1.flac', { album: 'X (Disc 1)' }), at('A/X/CD2/1.flac', { album: 'X (Disc 2)' })]))).toEqual([['A/X/CD1/1.flac', 'A/X/CD2/1.flac']]);
    expect(groupAlbums([at('mix/1.mp3', { album: 'X' }), at('mix/2.mp3', { album: 'Y' }), at('mix/3.mp3')])).toHaveLength(3);
    expect(groupAlbums([at('A/X/1.mp3', { album: 'X' }), at('A/X/2.mp3')])).toHaveLength(1);
  });

  it('falls back to folder names, and calls a mix of artists Various Artists', () => {
    const root = path.resolve('/music');
    expect(hintFor([at('NOFX/1994 - Punk in Drublic [FLAC]/01.flac')], root)).toMatchObject({ artist: 'NOFX', album: 'Punk in Drublic', year: 1994 });
    expect(hintFor([at('NOFX - Punk in Drublic (1994)/01.flac')], root)).toMatchObject({ artist: 'NOFX', album: 'Punk in Drublic', year: 1994 });
    expect(hintFor([at('c/1.mp3', { artist: 'A', album: 'C' }), at('c/2.mp3', { artist: 'B', album: 'C' })], root).artist).toBe('Various Artists');
    expect(hintFor([at('loose.mp3')], root)).toMatchObject({ artist: null, album: null });
  });
});
