import type { FoundRelease, ReleaseQuality } from '@offbeat/shared';
import { describe, expect, it } from 'vitest';
import { type PickRules, WAITS, nextSearchAt, picker, releaseTime, wanted, worstQuality } from '../src/music/pick.js';

const HOUR = 3_600_000;
const QUALITIES: ReleaseQuality[] = ['lossless', 'lossless-hires', 'mp3-320'];
const release = (id: string, over: Partial<FoundRelease> = {}): FoundRelease => ({
  id,
  title: `Artist - Album ${id}`,
  indexer: 'Alpha',
  protocol: 'usenet',
  sizeBytes: 1,
  ageDays: 10,
  seeders: null,
  quality: 'lossless',
  confidence: 95,
  accepted: true,
  reasons: [],
  ...over,
});
const pick = (releases: FoundRelease[], current: ReleaseQuality | null = null, rules: Partial<PickRules> = {}) =>
  picker({ qualities: QUALITIES, upgradeUntil: 'lossless', missing: current === null, blocked: new Set(), ...rules })(releases, current)?.id ?? null;

describe('choosing a release', () => {
  it.each<[string, Partial<FoundRelease>]>([
    ['rejected', { accepted: false }],
    ['unsure', { confidence: 79 }],
    ['a torrent', { protocol: 'torrent' }],
    ['a quality nobody wants', { quality: 'lossy' }],
    ['an unknown quality', { quality: 'unknown' }],
  ])('never takes one that is %s', (_why, over) => {
    expect(pick([release('a', over)])).toBeNull();
  });

  it('takes the best accepted quality first, in the order of the settings', () => {
    const found = [release('mp3', { quality: 'mp3-320', confidence: 100 }), release('hires', { quality: 'lossless-hires' }), release('flac')];
    expect(pick(found)).toBe('flac');
    expect(pick(found, null, { qualities: ['lossless-hires', 'lossless'] })).toBe('hires');
    expect(pick(found, null, { qualities: ['mp3-320'] })).toBe('mp3');
  });

  it('then the surest, then the newest, with names that failed before last', () => {
    expect(pick([release('a'), release('b', { confidence: 100 })])).toBe('b');
    expect(pick([release('a', { ageDays: null }), release('b', { ageDays: 900 }), release('c', { ageDays: 3 })])).toBe('c');
    expect(pick([release('a', { title: 'X', confidence: 100 }), release('b')], null, { failedTitles: new Set(['X']) })).toBe('b');
    expect(pick([release('a', { title: 'X' })], null, { failedTitles: new Set(['X']) })).toBe('a');
  });

  it('never takes a blocklisted one', () => {
    expect(pick([release('a', { confidence: 100 }), release('b')], null, { blocked: new Set(['a']) })).toBe('b');
  });

  it('only upgrades to something better, and stops at the quality to reach', () => {
    const all = [release('mp3', { quality: 'mp3-320' }), release('hires', { quality: 'lossless-hires' })];
    expect(pick(all, 'mp3-320')).toBe('hires');
    expect(pick([all[0]!], 'mp3-320')).toBeNull();
    expect(pick([release('flac')], 'lossless')).toBeNull();
    expect(pick([release('flac')], 'lossless-hires', { upgradeUntil: 'lossless-hires' })).toBeNull();
    expect(pick([release('flac')], 'mp3-320', { upgradeUntil: null })).toBeNull();
    // What is there is not on the list at all, so anything on it is better.
    expect(pick([all[0]!], 'lossy')).toBe('mp3');
  });

  it('fills in missing tracks with the same quality or better, never worse', () => {
    expect(pick([release('flac')], 'lossless', { missing: true })).toBe('flac');
    expect(pick([release('mp3', { quality: 'mp3-320' })], 'lossless', { missing: true })).toBeNull();
    expect(pick([release('mp3', { quality: 'mp3-320' })], 'mp3-320', { missing: true, upgradeUntil: null })).toBe('mp3');
  });
});

describe('what is wanted', () => {
  it('is what is missing, or below the quality to reach', () => {
    const options = { qualities: QUALITIES, upgradeUntil: 'lossless' } as const;
    expect(wanted({ missing: true, quality: null }, options)).toBe('missing');
    expect(wanted({ missing: false, quality: 'mp3-320' }, options)).toBe('upgrade');
    expect(wanted({ missing: false, quality: 'lossless' }, options)).toBeNull();
    expect(wanted({ missing: false, quality: 'mp3-320' }, { ...options, upgradeUntil: null })).toBeNull();
    // A target that is not accepted (any more) means the best one that is.
    expect(wanted({ missing: false, quality: 'mp3-320' }, { qualities: ['mp3-320'], upgradeUntil: 'lossless' })).toBeNull();
  });

  it('an album is as good as its worst file', () => {
    expect(worstQuality(['lossless', 'mp3-320', 'lossless-hires'], QUALITIES)).toBe('mp3-320');
    expect(worstQuality(['mp3-320', 'unknown'], QUALITIES)).toBe('unknown');
    expect(worstQuality([], QUALITIES)).toBeNull();
  });
});

describe('when to search again', () => {
  it('waits twice as long each time, up to a month', () => {
    let at = nextSearchAt('missing', 0, null);
    expect(at).toBe(0);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const next = nextSearchAt('missing', 0, at);
      waits.push((next - at) / HOUR);
      at = next;
    }
    expect(waits).toEqual([12, 12, 24, 48, 96, 192, 384, 720, 720]);
  });

  it('starts over at the release date', () => {
    expect(nextSearchAt('missing', 100 * HOUR, 50 * HOUR)).toBe(100 * HOUR);
    expect(nextSearchAt('missing', 100 * HOUR, 100 * HOUR)).toBe(112 * HOUR);
    expect(nextSearchAt('upgrade', 0, HOUR)).toBe(HOUR + WAITS.upgrade.min);
  });

  it('reads dates as exact as they are', () => {
    expect(releaseTime('2026')).toBe(Date.UTC(2026, 0, 1));
    expect(releaseTime('2026-05')).toBe(Date.UTC(2026, 4, 1));
    expect(releaseTime('2026-05-07')).toBe(Date.UTC(2026, 4, 7));
    expect(releaseTime('soon')).toBeNull();
    expect(releaseTime(null)).toBeNull();
  });
});
