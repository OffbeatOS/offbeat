import { chmodSync, linkSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { editFor } from '../src/music/tagging/fields.js';
import { inspect } from '../src/music/tagging/write.js';
import { flac, put } from './audio-files.js';
import { disk } from './broken-disk.js';
import { DRUBLIC, NOFX } from './fake-metadata.js';
import { tempFolder } from './music-helpers.js';
import { type Block, KNOWN, NOISE, commentList, comments, flacOf, flacParts, know, latin, streamInfo, tag } from './tag-files.js';

vi.mock('node:fs/promises', async (original) => (await import('./broken-disk.js')).breakable(await original()));

const make = (content: Buffer) => put(path.join(tempFolder(), 'x.flac'), content);
const INFO: Block = { type: 0, body: streamInfo() };
const padding = (n: number): Block => ({ type: 1, body: Buffer.alloc(n) });
const tags = (...list: (string | Buffer)[]): Block => ({ type: 4, body: comments(list) });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xd, 0xa, 0x1a, 0xa, 0, 0, 0, 13]), latin('IHDR'), Buffer.from([0, 0, 0, 40, 0, 0, 0, 30]), NOISE]);
const ALL = [
  'ALBUM=Punk in Drublic',
  `MUSICBRAINZ_RELEASEGROUPID=${DRUBLIC.mbid}`,
  'ALBUMARTIST=NOFX',
  `MUSICBRAINZ_ALBUMARTISTID=${NOFX.mbid}`,
  'DATE=1994-07-19',
  'ARTIST=NOFX',
  `MUSICBRAINZ_ARTISTID=${NOFX.mbid}`,
  'TITLE=Linoleum',
  'TRACKNUMBER=1',
  'TRACKTOTAL=3',
  `MUSICBRAINZ_TRACKID=${KNOWN.track!.recordingMbid}`,
  `MUSICBRAINZ_ALBUMID=${DRUBLIC.releases[0]!.mbid}`,
].sort();

describe('FLAC tags', () => {
  it('writes all of them to a file without any, and the sound stays the same', async () => {
    const file = make(flacOf([INFO]));
    const { bytes, info } = await tag(file);
    const { blocks, sound } = flacParts(bytes);
    expect(blocks.map((b) => b.type)).toEqual([0, 4, 1]);
    expect(commentList(blocks[1]!.body).sort()).toEqual(ALL);
    expect(sound.equals(flacParts(readFileSync(file)).sound)).toBe(true);
    expect(info.tags).toMatchObject({ title: 'Linoleum', albumArtist: 'NOFX', track: 1, trackTotal: 3, year: 1994, releaseGroupMbid: DRUBLIC.mbid });
  });

  it('keeps everything that is not its own: other tags as they are written, pictures, cue sheets, and unknown blocks', async () => {
    const strange = Buffer.concat([latin('Odd=caf'), Buffer.from([0xe9, 0xff])]);
    const others: Block[] = [{ type: 3, body: Buffer.alloc(36, 1) }, { type: 6, body: Buffer.concat([Buffer.alloc(31), PNG]) }, { type: 5, body: Buffer.alloc(400, 5) }, { type: 2, body: latin('riffabc') }, { type: 9, body: latin('new') }];
    const list = ['Comment=Mine', 'title=Old', strange, 'no equals sign', 'REPLAYGAIN_TRACK_GAIN=-6.2 dB', 'artist=NOFX feat. Someone', 'GENRE=Punk', 'GENRE=Ska'];
    const file = make(flacOf([INFO, others[0]!, tags(...list), ...others.slice(1), padding(3000)]));
    const { bytes } = await tag(file);
    // It all fits in the room there was, so nothing after it moves.
    expect(bytes.length).toBe(readFileSync(file).length);
    const { blocks } = flacParts(bytes);
    expect(blocks.map((b) => b.type)).toEqual([0, 3, 4, 6, 5, 2, 9, 1]);
    for (const block of others) expect(blocks.find((b) => b.type === block.type)!.body.equals(block.body)).toBe(true);
    expect(blocks[2]!.body.includes(strange)).toBe(true);
    const now = commentList(blocks[2]!.body);
    // In their old places, and the artist is the file's own.
    expect(now.slice(0, 2)).toEqual(['Comment=Mine', 'TITLE=Linoleum']);
    expect(now.slice(3, 8)).toEqual(['no equals sign', 'REPLAYGAIN_TRACK_GAIN=-6.2 dB', 'artist=NOFX feat. Someone', 'GENRE=Punk', 'GENRE=Ska']);
    expect(now.filter((c) => /^MUSICBRAINZ_ARTISTID/.test(c))).toEqual([]);
    expect(blocks[2]!.body.toString('latin1', 4, 11)).toBe('someone');
  });

  it('drops the rest when asked, but never a picture or what describes the sound', async () => {
    const picture: Block = { type: 6, body: Buffer.concat([Buffer.alloc(31), PNG]) };
    const file = make(flacOf([INFO, tags('COMMENT=x', 'TITLE=Linoleum'), picture, { type: 3, body: Buffer.alloc(18) }]));
    const { bytes } = await tag(file, { clear: true });
    const { blocks } = flacParts(bytes);
    expect(blocks.map((b) => b.type)).toEqual([0, 4, 6, 3, 1]);
    expect(commentList(blocks[1]!.body).sort()).toEqual(ALL);
  });

  it('adds a cover with its size, beside a picture that is there', async () => {
    const file = make(flacOf([INFO, { type: 6, body: Buffer.concat([Buffer.alloc(31), PNG]) }]));
    const { bytes } = await tag(file, { cover: { body: PNG, mime: 'image/png' } });
    const [, second] = flacParts(bytes).blocks.filter((b) => b.type === 6);
    expect([second!.body.readUInt32BE(0), second!.body.toString('latin1', 8, 17), second!.body.readUInt32BE(21), second!.body.readUInt32BE(25)]).toEqual([3, 'image/png', 40, 30]);
    expect(second!.body.subarray(41).equals(PNG)).toBe(true);
  });

  it.each([0, 1, 2, 3, 4, 5, 200, 100_000])('makes do with %i bytes of room', async (room) => {
    // The change needs exactly the room of one longer title.
    const file = make(flacOf([INFO, tags(...ALL.map((c) => (c.startsWith('TITLE') ? 'TITLE=X' : c))), ...(room ? [padding(room)] : [])]));
    const { bytes, info } = await tag(file);
    expect(info.tags.title).toBe('Linoleum');
    const { blocks, sound } = flacParts(bytes);
    expect(sound.length).toBe(NOISE.length + 2);
    if (room >= 200) expect(bytes.length).toBe(readFileSync(file).length);
    expect(blocks.filter((b) => b.type === 1)).toHaveLength(room === 3 ? 0 : 1);
  });

  it('gives other names for the same thing the same value, and leaves numbers that are right as they are', async () => {
    const right = ALL.filter((c) => !/^(TRACK|DATE)/.test(c));
    const same = await inspect(make(flacOf([INFO, tags(...right, 'TRACKNUMBER=01/03', 'DATE=1994-07-19T00:00:00')])));
    expect(editFor(same, KNOWN)).toEqual({});
    const file = make(flacOf([INFO, tags('ALBUM ARTIST=Nofx', 'TRACKNUMBER=02/09', 'TOTALTRACKS=9', 'DISCNUMBER=2', 'MUSICBRAINZ_RELEASETRACKID=abc')]));
    const { bytes } = await tag(file);
    const now = commentList(flacParts(bytes).blocks[1]!.body);
    expect(now).toEqual(expect.arrayContaining(['ALBUMARTIST=NOFX', 'ALBUM ARTIST=NOFX', 'TRACKNUMBER=1', 'TRACKTOTAL=3', 'TOTALTRACKS=3', 'DISCNUMBER=1']));
    expect(now.join()).not.toMatch(/2\/|=9|RELEASETRACKID/);
  });

  it('keeps an album credit that names more artists than the library knows', async () => {
    const layout = await inspect(make(flacOf([INFO, tags('ALBUMARTIST=NOFX & Rancid', `MUSICBRAINZ_ALBUMARTISTID=${NOFX.mbid}`, 'MUSICBRAINZ_ALBUMARTISTID=x')])));
    expect(Object.keys(editFor(layout, KNOWN))).not.toContain('albumArtist');
  });

  it('writes only what is true of the album when a file is on none of its tracks', async () => {
    const { info } = await tag(make(flacOf([INFO, tags('TITLE=Bonus', 'TRACKNUMBER=9')])), { known: know({ track: null }) });
    expect(info.tags).toMatchObject({ title: 'Bonus', track: 9, album: 'Punk in Drublic', recordingMbid: null, releaseMbid: null });
  });

  it.each([
    ['an ID3 tag in front', Buffer.concat([latin('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), flacOf([INFO])]), 'with an ID3 tag in front'],
    ['two sets of tags', flacOf([INFO, tags('A=1'), tags('B=2')]), 'more than one set of tags'],
    ['tags that end too soon', flacOf([INFO, { type: 4, body: comments(['TITLE=x']).subarray(0, -1) }]), 'tags are damaged'],
    ['tags with something after them', flacOf([INFO, { type: 4, body: Buffer.concat([comments(['TITLE=x']), latin('?')]) }]), 'tags are damaged'],
    ['a block that ends after the file', flacOf([INFO, padding(5000)]).subarray(0, 900), 'It is damaged'],
    ['no sound', flacOf([INFO], Buffer.alloc(0)), 'It is damaged'],
    ['something else for sound', flacOf([INFO], Buffer.alloc(500)), 'It is damaged'],
    ['another kind of file', latin('RIFF____WAVEfmt '), 'not really a FLAC file'],
    ['nothing in it', Buffer.alloc(0), 'not really a FLAC file'],
  ])('leaves a file with %s alone', async (_, content, reason) => {
    await expect(inspect(make(content))).rejects.toThrow(reason);
  });

  it('gives up on a file that is mostly empty blocks, which would take all memory', async () => {
    await expect(inspect(make(flacOf([INFO, ...Array.from({ length: 1000 }, () => padding(0))])))).rejects.toThrow('damaged');
  });

  it('refuses tags that are too large for the format', async () => {
    await expect(tag(make(flacOf([INFO])), { cover: { body: Buffer.alloc(17_000_000, 1), mime: 'image/jpeg' } })).rejects.toThrow('larger than a FLAC file allows');
  });

  it('trusts nothing it wrote until the disk gives it back', async () => {
    const file = make(flac({ title: 'Old' }));
    // One bit of the sound, of a tag, and of what describes the sound.
    for (const at of [-5, 90, 20]) {
      disk.after = (op, target) => {
        if (op !== 'sync' || !target!.endsWith('.part')) return;
        const bytes = readFileSync(target!);
        bytes[at < 0 ? bytes.length + at : at]! ^= 1;
        writeFileSync(target!, bytes);
      };
      await expect(tag(file), String(at)).rejects.toThrow(/did not come out right|damaged/);
      disk.after = null;
      const { rmSync } = await import('node:fs');
      rmSync(path.join(path.dirname(file), '.offbeat-0123456789abcdef.part'));
    }
  });

  it('gives up when the file changes while it is read', async () => {
    const file = make(flac({ title: 'Old' }));
    disk.after = (op) => {
      if (op === 'sync') writeFileSync(file, flac({ title: 'Something else' }));
    };
    const layout = await inspect(file);
    const { writeTagged } = await import('../src/music/tagging/write.js');
    await expect(writeTagged(file, `${file}.part`, { set: { title: ['x'] }, clear: false, cover: null }, layout)).rejects.toThrow(/changed meanwhile|did not come out right/);
  });

  it('leaves another name for the same file alone, and gives the new one the same rights', async () => {
    const file = make(flac({ title: 'Old' }));
    const shared = path.join(path.dirname(file), 'shared.flac');
    linkSync(file, shared);
    const before = readFileSync(shared);
    if (process.platform !== 'win32') chmodSync(file, 0o640);
    const { target } = await tag(file);
    expect(readFileSync(shared).equals(before)).toBe(true);
    expect(statSync(target).nlink).toBe(1);
    expect(statSync(target).mode).toBe(statSync(file).mode);
  });
});
