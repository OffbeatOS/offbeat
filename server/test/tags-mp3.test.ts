import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFor } from '../src/music/tagging/fields.js';
import { inspect } from '../src/music/tagging/write.js';
import { put } from './audio-files.js';
import { DRUBLIC, NOFX } from './fake-metadata.js';
import { tempFolder } from './music-helpers.js';
import { KNOWN, MP3_SOUND, ape, frame, id3, id3Parts, id3v1, know, latin, tag, text, unsync } from './tag-files.js';

const make = (...parts: Buffer[]) => put(path.join(tempFolder(), 'x.mp3'), Buffer.concat(parts));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2]), Buffer.from([0xff, 0, 0xff, 0xfb, 0xff]), Buffer.alloc(300, 0xff)]);
const picture = Buffer.concat([Buffer.from([0]), latin('image/jpeg\0'), Buffer.from([3, 0]), JPEG]);
const user = (about: string, value: string) => Buffer.concat([Buffer.from([0]), latin(`${about}\0${value}`)]);
const ids = (bytes: Buffer) => id3Parts(bytes).frames.map((f) => f.id);
const TITLE = 'Don\u2019t Call Me \u65e5\u672c';

describe('MP3 tags', () => {
  it('writes all of them to a file without any, and the sound stays the same', async () => {
    const { bytes, info } = await tag(make(MP3_SOUND));
    const { version, frames, rest } = id3Parts(bytes);
    expect(version).toBe(4);
    expect(frames.map((f) => f.id)).toEqual(['TALB', 'TXXX', 'TPE2', 'TXXX', 'TDRC', 'TPE1', 'TXXX', 'TIT2', 'TRCK', 'UFID', 'TXXX'].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)));
    expect(rest.equals(MP3_SOUND)).toBe(true);
    expect(info.tags).toMatchObject({ title: 'Linoleum', albumArtist: 'NOFX', artist: 'NOFX', track: 1, trackTotal: 3, year: 1994, recordingMbid: KNOWN.track!.recordingMbid, releaseMbid: DRUBLIC.releases[0]!.mbid, releaseGroupMbid: DRUBLIC.mbid });
  });
  const ORDER = ['TIT2', 'TPE1', 'TPE2', 'TALB', 'TRCK', 'TDRC', 'UFID', 'TXXX'];

  it.each([3, 4] as const)('stays with version 2.%i, and keeps every other frame as it is', async (version) => {
    const others = [frame(version, 'COMM', Buffer.concat([latin('\0eng\0'), latin('Mine')])), frame(version, 'APIC', picture), frame(version, 'TXXX', user('Rating', '5')), frame(version, 'PRIV', latin('x\0\xff\0\xff')), frame(version, 'TCON', text('Punk'))];
    const file = make(id3(version, Buffer.concat([others[0]!, frame(version, 'TIT2', text('Old')), ...others.slice(1), frame(version, 'TPE1', text('NOFX feat. Someone')), Buffer.alloc(2000)])), MP3_SOUND);
    const { bytes, info } = await tag(file, { known: know({ title: TITLE }) });
    // It fits in the room there was, so the sound stays where it is.
    expect(bytes.length).toBe(readFileSync(file).length);
    const now = id3Parts(bytes);
    expect(now.version).toBe(version);
    for (const one of others) expect(bytes.includes(one)).toBe(true);
    expect(ids(bytes).slice(0, 7)).toEqual(['COMM', 'TIT2', 'APIC', 'TXXX', 'PRIV', 'TCON', 'TPE1']);
    expect(ids(bytes)).toContain(version === 4 ? 'TDRC' : 'TYER');
    expect(ids(bytes)).not.toContain(version === 4 ? 'TYER' : 'TDRC');
    expect(info.tags).toMatchObject({ title: TITLE, artist: 'NOFX feat. Someone', album: 'Punk in Drublic', year: 1994 });
    expect(now.rest.equals(MP3_SOUND)).toBe(true);
  });

  it('makes room when there is none', async () => {
    const { bytes } = await tag(make(id3(4, frame(4, 'TIT2', text('Old'))), MP3_SOUND));
    expect(id3Parts(bytes).rest.equals(MP3_SOUND)).toBe(true);
    expect(bytes.subarray(0, 10 + id3Parts(bytes).size).subarray(-4096).every((b) => b === 0)).toBe(true);
  });

  it('reads tags that were changed so old players skip them, in both versions', async () => {
    const plain3 = Buffer.concat([frame(3, 'TIT2', text('Old \xff')), frame(3, 'APIC', picture), frame(3, 'TRCK', text('1/3'))]);
    const three = await tag(make(id3(3, unsync(plain3), 0x80), MP3_SOUND));
    expect(three.layout.values).toMatchObject({ title: ['Old \u00ff'], track: ['1'], trackTotal: ['3'] });
    expect(three.bytes.includes(frame(3, 'APIC', picture))).toBe(true);
    expect(three.bytes[5]).toBe(0);
    // In 2.4 each frame is changed by itself, and either the tag or the frame says so.
    const packed = unsync(picture);
    for (const [flag, own] of [[0x80, 0], [0x80, 2], [0, 2]] as const) {
      const file = make(id3(4, Buffer.concat([frame(4, 'APIC', packed, own), frame(4, 'TIT2', unsync(text('Old \xff')), own), frame(4, 'TPE1', text('NOFX'), own)]), flag), MP3_SOUND);
      const four = await tag(file);
      expect(four.layout.values).toMatchObject({ title: ['Old \u00ff'], artist: ['NOFX'] });
      expect(id3Parts(four.bytes).frames[0]).toMatchObject({ id: 'APIC', flags: 2 });
      expect(id3Parts(four.bytes).frames[0]!.body.equals(packed)).toBe(true);
    }
  });

  it('reads every encoding', async () => {
    const wide = (value: string) => Buffer.concat([Buffer.from([1]), Buffer.from(`\ufeff${value}`, 'utf16le')]);
    const big = Buffer.concat([Buffer.from([2]), Buffer.from('Albüm', 'utf16le').swap16()]);
    const bigMarked = Buffer.concat([Buffer.from([1]), Buffer.from('\ufeffArtist', 'utf16le').swap16()]);
    const wideUser = Buffer.concat([Buffer.from([1]), Buffer.from('\ufeffMusicBrainz Album Id\0\ufeffabc', 'utf16le')]);
    const { values } = await inspect(make(id3(4, Buffer.concat([frame(4, 'TIT2', wide(TITLE)), frame(4, 'TALB', big), frame(4, 'TPE1', bigMarked), frame(4, 'TXXX', wideUser), frame(4, 'TPE2', Buffer.from('\x03One\0Two')), frame(4, 'TDRC', text('2001-02'))])), MP3_SOUND));
    expect(values).toEqual({ title: [TITLE], album: ['Albüm'], artist: ['Artist'], releaseMbid: ['abc'], albumArtist: ['One', 'Two'], date: ['2001-02'] });
  });

  it('leaves a full date in the old frames alone when only the day is not known to them', async () => {
    const at = async (...frames: Buffer[]) => editFor(await inspect(make(id3(3, Buffer.concat(frames)), MP3_SOUND)), KNOWN).date;
    expect(await at(frame(3, 'TYER', text('1994')))).toBeUndefined();
    expect(await at(frame(3, 'TYER', text('1994')), frame(3, 'TDAT', text('1907')))).toBeUndefined();
    expect(await at(frame(3, 'TYER', text('2008')))).toEqual(['1994']);
    // The day of another year goes with that year.
    const { bytes } = await tag(make(id3(3, Buffer.concat([frame(3, 'TYER', text('2008')), frame(3, 'TDAT', text('0101'))])), MP3_SOUND));
    expect(ids(bytes)).not.toContain('TDAT');
  });

  it('gives an ID3v1 tag at the end the same values, as far as it can, and keeps its comment and genre', async () => {
    const { bytes } = await tag(make(MP3_SOUND, id3v1('Old')), { known: know({ title: TITLE }) });
    const old = bytes.subarray(-128);
    expect(old.toString('latin1', 0, 33).replace(/\0+$/, '')).toBe('TAGDon?t Call Me ??');
    expect(old.toString('latin1', 93, 107)).toBe('1994my comment');
    expect([old[126], old[127]]).toEqual([1, 17]);
    expect(id3Parts(bytes).rest.subarray(0, -128).equals(MP3_SOUND)).toBe(true);
  });

  it('keeps an APE tag that only has things of its own, and does not contradict one that has more', async () => {
    const gain = ape({ REPLAYGAIN_TRACK_GAIN: '-5 dB', MP3GAIN_UNDO: '+002' });
    const kept = await tag(make(MP3_SOUND, gain, id3v1('Old')));
    expect(kept.bytes.subarray(-128 - gain.length, -128).equals(gain)).toBe(true);
    expect(kept.layout.others.map((o) => o.name)).toEqual(['APE tag']);

    const file = make(id3(4, frame(4, 'TIT2', text('Old'))), MP3_SOUND, ape({ Title: 'Old', Track: '1/3', Year: '1994' }));
    const layout = await inspect(file);
    expect(layout.conflict(editFor(layout, KNOWN))).toContain('second set of tags (APE)');
    const right = await inspect(make(MP3_SOUND, ape({ Title: 'Linoleum', Track: '01/3', Year: '1994-07-19' })));
    expect(right.conflict(editFor(right, KNOWN))).toBeNull();
    const cleared = await tag(file, { clear: true });
    expect(id3Parts(cleared.bytes).rest.equals(MP3_SOUND)).toBe(true);
  });

  it('gives up on a pile of tags, which would take forever', async () => {
    await expect(inspect(make(MP3_SOUND, ...Array.from({ length: 12 }, () => ape({}))))).rejects.toThrow('pile of tags');
    await expect(inspect(make(id3(4, Buffer.concat(Array.from({ length: 10_001 }, () => frame(4, 'PRIV', Buffer.alloc(0))))), MP3_SOUND))).rejects.toThrow('damaged');
  });

  it('keeps lyrics at the end, and bytes it does not know', async () => {
    const body = 'LYRICSBEGININD0000200';
    const lyrics = latin(`${body}${String(body.length).padStart(6, '0')}LYRICS200`);
    const odd = Buffer.from('something appended');
    const { bytes, layout } = await tag(make(id3(4, Buffer.alloc(50)), Buffer.alloc(7), MP3_SOUND, odd, lyrics, id3v1('Old')));
    expect(layout.others.map((o) => o.name)).toEqual(['Lyrics3 tag']);
    expect(id3Parts(bytes).rest.subarray(0, -128).equals(Buffer.concat([Buffer.alloc(7), MP3_SOUND, odd, lyrics]))).toBe(true);
  });

  it('adds a cover, and drops the rest but pictures when asked', async () => {
    const { bytes, info } = await tag(make(id3(3, Buffer.concat([frame(3, 'COMM', latin('\0eng\0Mine')), frame(3, 'APIC', picture), frame(3, 'TXXX', user('Rating', '5'))])), MP3_SOUND), { clear: true, cover: { body: JPEG, mime: 'image/jpeg' } });
    expect(ids(bytes).filter((id) => id === 'APIC')).toHaveLength(2);
    expect(ids(bytes)).not.toContain('COMM');
    expect(bytes.includes(latin('Rating'))).toBe(false);
    expect(info.tags.album).toBe('Punk in Drublic');
  });

  it('writes one frame where there were two', async () => {
    const { bytes } = await tag(make(id3(4, Buffer.concat([frame(4, 'TIT2', text('One')), frame(4, 'TIT2', text('Two')), frame(4, 'UFID', latin('http://other.org\0abc')), frame(4, 'TXXX', user('musicbrainz album id', 'x'))])), MP3_SOUND));
    expect(ids(bytes).filter((id) => id === 'TIT2')).toHaveLength(1);
    expect(ids(bytes).filter((id) => id === 'UFID')).toHaveLength(2);
    expect(id3Parts(bytes).frames.filter((f) => /musicbrainz album id/i.test(f.body.toString('latin1')))).toHaveLength(1);
  });

  it.each([
    ['an old tag', [id3(2, Buffer.alloc(20)), MP3_SOUND], 'ID3v2.2'],
    ['a version of the future', [id3(5, Buffer.alloc(20)), MP3_SOUND], 'ID3 tag is damaged'],
    ['two tags', [id3(4, frame(4, 'TIT2', text('One'))), id3(4, frame(4, 'TIT2', text('Two'))), MP3_SOUND], 'more than one ID3 tag'],
    ['a tag at the end', [MP3_SOUND, Buffer.alloc(200), latin('3DI'), Buffer.alloc(7)], 'ID3 tag at its end'],
    ['an extended header', [id3(4, Buffer.alloc(20), 0x40), MP3_SOUND], 'rare features'],
    ['a frame that ends after the tag', [id3(4, frame(4, 'TIT2', text('Title')).subarray(0, -2)), MP3_SOUND], 'ID3 tag is damaged'],
    ['sizes written the wrong way', [id3(4, Buffer.concat([frame(3, 'COMM', Buffer.alloc(200, 65)), frame(4, 'TIT2', text('x'))])), MP3_SOUND], 'ID3 tag is damaged'],
    ['something after its frames', [id3(4, Buffer.concat([frame(4, 'TIT2', text('x')), Buffer.alloc(20), latin('?')])), MP3_SOUND], 'ID3 tag is damaged'],
    ['a compressed title', [id3(3, frame(3, 'TIT2', latin('zzzz'), 0x80)), MP3_SOUND], 'compressed or encrypted'],
    ['a broken APE tag', [MP3_SOUND, latin('APETAGEX'), Buffer.from([0xd0, 7, 0, 0, 0xff, 0xff, 0xff, 0, 1, 0, 0, 0]), Buffer.alloc(12)], 'APE tag is damaged'],
    ['a tag longer than the file', [id3(4, Buffer.alloc(5000)).subarray(0, 900)], 'ID3 tag is damaged'],
    ['a tag and no sound', [id3(4, Buffer.alloc(500))], 'not really an MP3'],
    ['another kind of file', [latin('RIFF____WAVEfmt ')], 'not really an MP3'],
    ['nothing in it', [], 'not really an MP3'],
  ])('leaves a file with %s alone', async (_, parts, reason) => {
    await expect(inspect(make(...parts))).rejects.toThrow(reason);
  });

  it('writes a file whose last frame is cut off, as many are', async () => {
    const { bytes } = await tag(make(MP3_SOUND.subarray(0, -100)));
    expect(id3Parts(bytes).rest.equals(MP3_SOUND.subarray(0, -100))).toBe(true);
  });

  it('knows an artist whose name looks like two', async () => {
    const known = { ...KNOWN, artist: { name: 'AC/DC', mbid: NOFX.mbid } };
    for (const version of [3, 4] as const) expect((await tag(make(id3(version, frame(version, 'TIT2', text('Old'))), MP3_SOUND), { known })).info.tags).toMatchObject({ artist: expect.stringMatching(/^AC/), albumArtist: 'AC/DC' });
  });
});
