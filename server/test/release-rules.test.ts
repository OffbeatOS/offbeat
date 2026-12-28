import type { AlbumReleases, ReleaseRule, ReleaseRulesView } from '@offbeat/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { downloads, musicAlbums } from '../src/db/schema.js';
import { type Scored, fits, scorer, validWords } from '../src/finder/scoring.js';
import { GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';
import { NEWZNAB_KEY, refusal, startFakeNewznab } from './fake-newznab.js';

const rule = (over: Partial<ReleaseRule>): ReleaseRule => ({ name: 'Rule', words: '', indexer: null, protocol: null, minMb: null, maxMb: null, score: 10, ...over });
const release = (over: Partial<Scored> = {}): Scored => ({ title: 'Björk - Homogenic (1997) [WEB-FLAC 24bit]-GRP', indexer: 'Alpha', protocol: 'usenet', sizeBytes: 300 * 1024 * 1024, ...over });
const total = (over: Partial<ReleaseRule>, found: Partial<Scored> = {}) => scorer({ rules: [rule(over)], minScore: null })(release(found))!.total;

describe('words with stars', () => {
  it.each([
    ['web', 'web', true], ['web', 'we', false], ['webrip', 'web*', true], ['web', 'web*', true], ['24bit', '*bit', true], ['abcabd', 'a*bd', true],
    ['abc', '*b*', true], ['abc', '*x*', false], ['', '*', true], ['a', '', false], ['aab', 'a*ab', true], ['ab', 'a*ab', false],
  ])('%s, looked for with %s: %s', (word, pattern, expected) => {
    expect(fits(word, pattern)).toBe(expected);
  });

  it('are quick for patterns that would hang a regular expression', () => {
    const rules = Array.from({ length: 20 }, () => rule({ words: `${'a*'.repeat(99)}b` }));
    const score = scorer({ rules, minScore: null });
    const start = performance.now();
    for (let i = 0; i < 50; i++) expect(score(release({ title: 'a'.repeat(50_000) }))!.total).toBe(0);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('need a letter or a number in every choice', () => {
    for (const fine of ['', 'web', 'web, flac*', '24']) expect(validWords(fine)).toBe(true);
    for (const wrong of ['*', 'web,', 'web, * *', '-']) expect(validWords(wrong)).toBe(false);
  });
});

describe('what a rule fits', () => {
  it('is whole words in a row, whatever their case, accents, and punctuation, or one of several choices', () => {
    for (const words of ['web', 'WEB flac', 'bjork', 'Björk homogenic', 'vinyl, web', '24*', 'grp']) expect(total({ words })).toBe(10);
    for (const words of ['we', 'flac web', 'vinyl', 'vinyl, cd']) expect(total({ words })).toBe(0);
    // Not a regular expression.
    expect(total({ words: 'fl.c' })).toBe(0);
  });

  it('is everything the rule asks for', () => {
    expect(total({ indexer: 'alpha' })).toBe(10);
    expect(total({ indexer: 'alph' })).toBe(0);
    expect(total({ protocol: 'torrent' })).toBe(0);
    expect(total({ minMb: 300, maxMb: 300 })).toBe(10);
    expect(total({ minMb: 301 })).toBe(0);
    expect(total({ maxMb: 299 })).toBe(0);
    expect(total({ maxMb: 299 }, { sizeBytes: null })).toBe(0);
    expect(total({ words: 'web', indexer: 'Alpha', maxMb: 100 })).toBe(0);
  });

  it('adds up, and says which rules counted; never beats every score', () => {
    const rules = [rule({ name: 'Web', words: 'web' }), rule({ name: 'Big', minMb: 200, score: -3 }), rule({ name: 'Vinyl', words: 'vinyl' })];
    const counted = [{ name: 'Web', score: 10 }, { name: 'Big', score: -3 }];
    expect(scorer({ rules, minScore: 7 })(release())).toEqual({ total: 7, refused: null, rules: counted });
    expect(scorer({ rules, minScore: 8 })(release())).toEqual({ total: 7, refused: 'too low', rules: counted });
    expect(scorer({ rules: [...rules, rule({ name: 'No', words: 'grp', score: null })], minScore: 8 })(release())!.refused).toBe('never');
    expect(scorer({ rules: [], minScore: null })(release())).toBeNull();
  });
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

const FLAC = 'Boards of Canada - Geogaddi (2002) FLAC';
const WEB = 'Boards of Canada - Geogaddi (2002) WEB FLAC';
const MP3 = 'Boards of Canada - Geogaddi (2002) MP3 320';

describe('rules in Settings, Releases', () => {
  async function setup() {
    const app = await acquisitionApp(cleanup);
    const save = (change: object) => app.call('PUT', '/settings/release-rules', change);
    const { id } = seedAlbum(app.db, GEOGADDI);
    const search = async () => {
      app.app.acquisition.search([id]);
      await app.app.acquisition.idle();
      const taken = app.db.select().from(downloads).get()?.releaseTitle ?? null;
      app.db.delete(downloads).run();
      return taken;
    };
    return { ...app, save, search, note: () => app.db.select().from(musicAlbums).get()!.searchNote };
  }

  it('are checked before they are saved', async () => {
    const { save } = await setup();
    const why = async (change: object) => {
      const res = await save(change);
      return [res.statusCode, res.json<{ message?: string }>().message];
    };
    expect(await why({ rules: [rule({})] })).toEqual([400, 'rules.0: say what the rule looks for']);
    expect((await why({ rules: [rule({ words: 'web, *' })] }))[1]).toContain('every choice needs a letter or a number');
    expect((await why({ rules: [rule({ words: 'x'.repeat(201) })] }))[0]).toBe(400);
    expect((await why({ rules: [rule({ minMb: 5, maxMb: 4 })] }))[1]).toContain('the largest size is below the smallest');
    expect((await why({ rules: Array.from({ length: 101 }, () => rule({ words: 'x' })) }))[1]).toContain('100 rules at most');
    expect((await why({ rules: [rule({ words: 'x', score: 1001 })] }))[0]).toBe(400);
    const saved = await save({ rules: [rule({ words: ' web ' })], minScore: -5 });
    expect(saved.json<ReleaseRulesView>()).toMatchObject({ rules: [rule({ words: 'web' })], minScore: -5, preferred: 'usenet', indexers: [] });
  });

  it('order releases of the same quality, never of different ones, and show why in Find Releases', async () => {
    const { call, save, search, prowlarr } = await setup();
    prowlarr.state.results = () => [offer(MP3), offer(WEB, { age: 900 }), offer(FLAC, { age: 1 })];
    expect(await search()).toBe(FLAC);
    const plain = (await call('GET', `/albums/${GEOGADDI}/releases`)).json<AlbumReleases>().releases;
    expect(plain.every((r) => !('score' in r))).toBe(true);
    await save({ rules: [rule({ name: 'Web', words: 'web', score: 5 }), rule({ name: 'Small', words: 'mp3', score: 500 })] });
    expect(await search()).toBe(WEB);
    const { releases } = (await call('GET', `/albums/${GEOGADDI}/releases`)).json<AlbumReleases>();
    expect(releases.map((r) => [r.title, r.score!.total])).toEqual([[WEB, 5], [FLAC, 0], [MP3, 500]]);
    expect(releases[0]!.score!.rules).toEqual([{ name: 'Web', score: 5 }]);
  });

  it('keep a release from being picked, and say so, but not from being chosen', async () => {
    const { save, search, note, prowlarr, find, download } = await setup();
    prowlarr.state.results = () => [offer(FLAC)];
    await save({ rules: [rule({ name: 'No thanks', words: 'flac', score: null })] });
    expect(await search()).toBeNull();
    expect(note()).toBe('Found only releases that the rules in Settings, Releases leave out.');
    await save({ rules: [rule({ words: 'flac', score: 4 })], minScore: 5 });
    expect(await search()).toBeNull();
    const [found] = (await find()).releases;
    expect(found).toMatchObject({ accepted: true, score: { refused: 'too low' } });
    expect((await download(found!.id)).statusCode).toBe(202);
  });

  it('about one indexer apply to its copy of a post, and leave the others', async () => {
    const { app, call, save, prowlarr, find, sab } = await setup();
    const two = await startFakeNewznab();
    cleanup.push(() => two.close());
    await call('POST', '/settings/indexers', { name: 'Two', url: two.url, apiKey: NEWZNAB_KEY, categories: [3000], enabled: true, priority: 50 });
    const posted = new Date(Date.now() - 86_400_000);
    prowlarr.state.results = () => [offer(FLAC, { publishDate: posted.toISOString() })];
    two.state.results = () => [{ title: FLAC, guid: 'b', posted }];
    expect((await find()).releases.map((r) => r.indexer)).toEqual(['Alpha']);
    await save({ rules: [rule({ indexer: 'two' })] });
    expect((await find()).releases.map((r) => r.indexer)).toEqual(['Two']);
    // Never from Alpha: also not when Two does not hand it over.
    await save({ rules: [rule({ indexer: 'Alpha', score: null })] });
    two.state.nzb = refusal(300, 'No such item');
    app.acquisition.search([1]);
    await app.acquisition.idle();
    expect(two.state.downloads).toEqual(['b']);
    expect(prowlarr.state.downloads).toEqual([]);
    expect(sab.state.jobs).toEqual([]);
  });

  it('hold for new posts too', async () => {
    const { app, db, save, prowlarr } = await setup();
    prowlarr.state.results = () => [offer(FLAC)];
    await save({ rules: [rule({ words: 'flac', score: null })] });
    await app.newPosts.check();
    expect(db.select().from(downloads).all()).toEqual([]);
  });
});
