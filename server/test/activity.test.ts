import type { ActivityHistory, ActivitySnapshot } from '@offbeat/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forMembers } from '../src/api/activity.js';
import { formatTimeLeft } from '../src/activity/mapping.js';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { downloads, musicHistory, requests, sessions } from '../src/db/schema.js';
import { BOC, GEOGADDI, acquisitionApp, offer } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';
import { tmpImageDir } from './helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});

async function setup(activity: NonNullable<Parameters<typeof acquisitionApp>[1]>['activity'] = {}) {
  const made = await acquisitionApp(cleanup, { activity: { activeMs: 40, watchedIdleMs: 10_000, unwatchedMs: 10_000, burstMs: 0, ...activity } });
  /** A download on its way, as if started earlier; SABnzbd knows the job. */
  const going = (id: string) => {
    made.sab.state.jobs.push({ id, name: 'x', category: 'music', nzb: '', status: 'Downloading', mb: 400, mbleft: 100, timeleft: '0:03:10' });
    return made.db
      .insert(downloads)
      .values({ jobId: id, albumMbid: GEOGADDI, albumTitle: 'Geogaddi', artistMbid: BOC.mbid, artistName: BOC.name, releaseTitle: 'x', indexer: 'Alpha', quality: 'lossless', automatic: true })
      .returning()
      .get();
  };
  /** Every poll with something active asks SABnzbd twice (queue and history). */
  const polls = () => Math.floor(made.sab.state.addresses.length / 2);
  return { ...made, going, polls };
}

describe('what members see of Activity', () => {
  it('leaves out folders of the server and addresses of other services', () => {
    const item = { id: 'download:1', reason: 'Offbeat cannot find /downloads/x, where it was finished.', messages: ['/downloads/x: no access', 'C:\\music is full', 'AC/DC has 3 tracks too few'] };
    const { error, attention, history } = forMembers({
      attention: [item, { ...item, reason: 'Downloaded, but 3 tracks are missing.' }],
      inProgress: [], history: [{ id: 'history:1', detail: 'No access to /downloads/x' }, { id: 'history:2', detail: 'Nothing found.' }], updatedAt: null, error: 'Could not connect to SABnzbd at 10.0.0.5:8080',
    } as unknown as ActivitySnapshot);
    expect(error).not.toContain('10.0.0.5');
    expect(attention.map((i) => i.reason)).toEqual(['Something went wrong. An admin can see more here.', 'Downloaded, but 3 tracks are missing.']);
    expect(history.map((h) => h.detail)).toEqual([null, 'Nothing found.']);
    expect(attention[0]!.messages).toEqual(['AC/DC has 3 tracks too few']);
  });
});

describe('activity snapshot', () => {
  it('says how far a download is, and who asked for its album', async () => {
    const { app, db, going, poll } = await setup();
    const { id } = going('a');
    expect((await poll()).inProgress).toMatchObject([
      { id: `download:${id}`, state: 'downloading', progress: 0.75, detail: '75%, about 3 min left', canCancel: true, source: 'Found by Offbeat' },
    ]);
    db.insert(requests).values({ userId: 1, requestedBy: 'sam', artistMbid: BOC.mbid, albumMbid: GEOGADDI }).run();
    const snap = await poll();
    expect(snap.inProgress[0]!.source).toBe('requested by sam');
    expect(snap.inProgress[0]!.coverUrl).toBe(`api/v1/images/album/${GEOGADDI}`);
    expect(app.activity.current().updatedAt).not.toBeNull();
    expect(formatTimeLeft('1.02:00:00')).toBe('about 26 hours left');
    expect(formatTimeLeft('00:00:20')).toBe('less than a minute left');
  });

  it('lists what happened, newest first, however far back somebody looks', async () => {
    const { db, poll, call } = await setup();
    const add = (event: 'imported' | 'upgraded' | 'grabbed' | 'failed', albumTitle: string, at: string) =>
      db.insert(musicHistory).values({ event, albumMbid: GEOGADDI, albumTitle, artistMbid: BOC.mbid, artistName: BOC.name, at: new Date(at) }).run();
    add('imported', 'Older', '2026-09-26T05:44:35Z');
    add('upgraded', 'Newer', '2026-09-27T05:44:35Z');
    add('grabbed', 'No', '2026-09-28T05:44:35Z');
    add('failed', 'Failed', '2026-09-28T05:44:35Z');
    expect((await poll()).history).toMatchObject([
      { albumTitle: 'Failed', event: 'failed' },
      { albumTitle: 'Newer', event: 'upgraded', date: '2026-09-27T05:44:35.000Z', source: 'Found by Offbeat' },
      { albumTitle: 'Older', event: 'imported' },
    ]);
    const page = async (limit: number) => (await call('GET', `/activity/history?limit=${limit}`)).json<ActivityHistory>();
    expect(await page(2)).toMatchObject({ items: [{ albumTitle: 'Failed' }, { albumTitle: 'Newer' }], more: true });
    expect(await page(3)).toMatchObject({ more: false });
    expect((await call('GET', '/activity/history?limit=0')).statusCode).toBe(400);
  });
});

describe('the history', () => {
  it('keeps a search that found nothing, once for each time in a row', async () => {
    const { app, db, poll, prowlarr } = await setup();
    const { id } = seedAlbum(db, GEOGADDI);
    const search = async (found: string[]) => {
      prowlarr.state.results = () => found.map((title) => offer(title));
      app.acquisition.search([id]);
      await app.acquisition.idle();
      return (await poll()).history;
    };
    expect(await search([])).toMatchObject([{ event: 'not-found', albumTitle: 'Geogaddi', albumMbid: GEOGADDI, artistName: BOC.name, detail: 'Nothing found.', source: 'Wanted' }]);
    expect(await search(['Boards of Canada - Geogaddi (2002) MP3 128kbps'])).toMatchObject([{ event: 'not-found', detail: 'Found only in Lossy, which you do not accept.' }]);
    await search(['Boards of Canada - Geogaddi (2002) FLAC']);
    const active = app.activity.current().inProgress[0]!;
    await app.activity.cancel(active.id);
    expect((await poll()).history.map((h) => h.event)).toEqual(['cancelled', 'not-found']);
    expect((await search([])).map((h) => h.event)).toEqual(['not-found', 'cancelled', 'not-found']);
  });

  it('lists a failure once it no longer needs attention', async () => {
    const { app, start, fail, poll } = await setup();
    await start();
    fail();
    const { attention, history } = await poll();
    expect(attention).toHaveLength(1);
    expect(history).toEqual([]);
    await app.activity.cancel(attention[0]!.id);
    expect(await poll()).toMatchObject({ attention: [], history: [{ event: 'failed', detail: 'Aborted, cannot be completed' }] });
  });
});

describe('retry, import, and cancel', () => {
  it('retry on a failure searches again; the album is added when it was not in the library', async () => {
    const { app, call, start, fail, poll, fake, prowlarr } = await setup();
    await start();
    fail();
    const failed = (await poll()).attention[0]!;
    prowlarr.state.queries = [];
    expect((await call('POST', `/activity/${failed.id}/retry`)).statusCode).toBe(202);
    expect(fake.ensured).toEqual([GEOGADDI]);
    expect(app.activity.current().attention).toEqual([]); // not while it is being looked for
    await app.acquisition.idle();
    expect(prowlarr.state.queries).not.toEqual([]);
    expect((await poll()).attention).toHaveLength(1); // nothing else was found
  });

  it('retry says so when there is nothing to search with', async () => {
    const { call, start, fail, poll } = await setup();
    await start();
    fail();
    const failed = (await poll()).attention[0]!;
    await call('DELETE', '/settings/prowlarr');
    expect((await call('POST', `/activity/${failed.id}/retry`)).statusCode).toBe(409);
    expect((await poll()).attention).toHaveLength(1);
  });

  it('404s items that are gone or cannot do that, and rejects malformed ids', async () => {
    const { call, going } = await setup();
    const { id } = going('a');
    expect((await call('POST', '/activity/download:999/retry')).statusCode).toBe(404);
    expect((await call('POST', `/activity/download:${id}/retry`)).statusCode).toBe(404);
    expect((await call('POST', `/activity/download:${id}/import`)).statusCode).toBe(404);
    expect((await call('DELETE', '/activity/search:1')).statusCode).toBe(404);
    expect((await call('POST', '/activity/../../etc/retry')).statusCode).toBe(404);
    expect((await call('POST', '/activity/queue:1/retry')).statusCode).toBe(400);
  });

  it('shows an add while it runs, and a failed one under needs attention with retry', async () => {
    const { app, call } = await setup();
    let answer: (error?: Error) => void = () => undefined;
    let calls = 0;
    app.catalog.addAlbum = () => {
      calls++;
      return new Promise((resolve, reject) => (answer = (error) => (error ? reject(error) : resolve({ status: { kind: 'requested' } } as never))));
    };
    const results: unknown[] = [];
    app.activity.subscribe((e) => e.type === 'add-result' && results.push(e.data));
    await app.activity.startAlbumAdd(GEOGADDI, BOC.mbid, 1);
    await app.activity.startAlbumAdd(GEOGADDI, BOC.mbid, 1); // a double click
    expect(calls).toBe(1);
    await app.activity.refresh();
    expect(app.activity.current().inProgress).toMatchObject([{ id: `add:${GEOGADDI}`, state: 'adding', albumTitle: 'Geogaddi', source: 'requested by sam' }]);
    expect(app.catalog.isAdding(GEOGADDI)).toBe(true);
    answer(new Error('No such artist'));
    await new Promise((r) => setTimeout(r, 30));
    await app.activity.refresh();
    expect(app.activity.current().attention).toMatchObject([{ id: `add:${GEOGADDI}`, state: 'failed', reason: 'No such artist', canRetry: true }]);
    expect((await call('POST', `/activity/add:${GEOGADDI}/retry`)).statusCode).toBe(202);
    answer();
    await new Promise((r) => setTimeout(r, 30));
    await app.activity.refresh();
    expect(app.activity.current()).toMatchObject({ attention: [], inProgress: [] });
    expect(results).toMatchObject([{ ok: false, error: 'No such artist' }, { ok: true, status: { kind: 'requested' } }]);
  });
});

describe('polling', () => {
  it('polls quickly only while something is moving and someone is watching', async () => {
    const { app, going, polls, sab } = await setup({ activeMs: 30 });
    app.activity.start();
    const off = app.activity.subscribe(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    going('a');
    await app.activity.wake();
    const before = polls();
    await new Promise((r) => setTimeout(r, 600));
    expect(polls() - before).toBeGreaterThanOrEqual(4);

    // Paused: nothing moves by itself, so back to the slow interval.
    sab.state.jobs[0]!.status = 'Paused';
    await new Promise((r) => setTimeout(r, 200));
    const paused = polls();
    await new Promise((r) => setTimeout(r, 400));
    expect(polls() - paused).toBeLessThanOrEqual(1);
    off();
  });

  it('starts polling on its own once the app is ready', async () => {
    const { app, going, polls } = await setup({ autoStart: true, watchedIdleMs: 50 });
    going('a');
    const off = app.activity.subscribe(() => undefined);
    await new Promise((r) => setTimeout(r, 500));
    expect(polls()).toBeGreaterThanOrEqual(3);
    off();
  });

  it('survives the database closing under it during shutdown', async () => {
    const db = openDatabase(':memory:');
    const app = await buildApp({
      config: { baseUrl: '', trustProxy: false, logLevel: 'error' },
      db,
      secretKey: randomBytes(32),
      imageCacheDir: tmpImageDir(),
      webRoot: null,
      logger: false,
      activity: { watchedIdleMs: 20, unwatchedMs: 20 },
      acquisition: { tickMs: 20 },
    });
    await app.ready(); // polling and the search schedule start on their own
    db.$client.close();
    // Both keep firing against the closed database; nothing may escape as an error.
    await expect(app.activity.refresh()).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 100));
    await app.close();
  });

  it('abandons a poll SABnzbd never answers, says so, and recovers', async () => {
    const { app, going, sab } = await setup({ pollTimeoutMs: 200 });
    going('a');
    sab.state.stall = true;
    await app.activity.refresh(); // resolves once abandoned, instead of hanging
    expect(app.activity.current().error).toMatch(/taking too long/);
    expect(app.activity.current().inProgress).toHaveLength(1);
    sab.state.stall = false;
    await app.activity.refresh();
    expect(app.activity.current()).toMatchObject({ error: null, inProgress: [{ state: 'downloading' }] });
  });
});

describe('server-sent events', () => {
  it('streams the snapshot, then pushes changes', async () => {
    const { app, db, cookie } = await setup();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/v1/events`, { headers: { cookie }, signal: controller.signal });
    expect(response.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const nextEvent = async (): Promise<{ event: string; data: unknown }> => {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = block.match(/^event: (.+)$/m)?.[1];
          const data = block.match(/^data: (.+)$/m)?.[1];
          if (event && data) return { event, data: JSON.parse(data) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended');
        buffer += decoder.decode(value, { stream: true });
      }
    };
    expect((await nextEvent()).event).toBe('activity');

    // Without waiting for a poll: a search is pushed as it starts.
    const album = seedAlbum(db, GEOGADDI);
    app.acquisition.search([album.id]);
    let pushed = await nextEvent();
    while (!(pushed.data as ActivitySnapshot).inProgress.length) pushed = await nextEvent();
    expect((pushed.data as ActivitySnapshot).inProgress[0]).toMatchObject({ id: `search:${album.id}`, state: 'searching' });
    controller.abort();
    await app.acquisition.idle();
  });

  it('ends when whoever opened it is signed out', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { app, db, cookie } = await setup();
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const reader = (await fetch(`${address}/api/v1/events`, { headers: { cookie } })).body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (!text.includes('event: activity')) text += decoder.decode((await reader.read()).value);
      vi.advanceTimersByTime(25_000);
      while (!text.includes(': ping')) text += decoder.decode((await reader.read()).value);
      db.delete(sessions).run();
      vi.advanceTimersByTime(25_000);
      while (!(await reader.read()).done);
    } finally {
      vi.useRealTimers();
    }
  });

  it('needs a session', async () => {
    const { app } = await setup();
    expect((await app.inject('/api/v1/events')).statusCode).toBe(401);
  });
});
