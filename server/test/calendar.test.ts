import type { CalendarFeed, CalendarResponse } from '@offbeat/shared';
import { eq } from 'drizzle-orm';
import { Writable } from 'node:stream';
import { hashPassword } from '../src/auth/password.js';
import { afterEach, describe, expect, it } from 'vitest';
import { settings, users } from '../src/db/schema.js';
import { BOC, GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { WORLD } from './fake-catalog.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});
const setup = (options: Parameters<typeof acquisitionApp>[1] = {}) => acquisitionApp(cleanup, { connect: false, ...options });

const NOW = Date.parse('2026-05-10T12:00:00Z');
const OTHERS = WORLD[1]!.albums[0]!.mbid;

describe('the release calendar', () => {
  it('has what is coming, soonest first, and what came out lately, newest first', async () => {
    const { app, db } = await setup();
    const { artistId } = seedAlbum(db, GEOGADDI, { releaseDate: '2026-05-20', type: 'Album' });
    const same = (mbid: string, releaseDate: string, over = {}) => seedAlbum(db, mbid, { releaseDate, type: 'Album', artistId, monitored: false, ...over });
    same('month', '2026-06');
    same('year', '2027');
    same('today', '2026-05-10');
    same('this month', '2026-05');
    same('last month', '2026-04-11');
    same('long ago', '2025-12-01');
    same('single', '2026-05-21', { type: 'Single' });
    same('wanted single', '2026-05-22', { type: 'Single', monitored: true });
    seedAlbum(db, OTHERS, { releaseDate: '2026-05-20', type: 'Album', artistMonitored: false });

    const { upcoming, recent } = app.calendar.read(NOW);
    expect(upcoming.map((r) => r.mbid)).toEqual([GEOGADDI, 'wanted single', 'month', 'year']);
    expect(recent.map((r) => r.mbid)).toEqual(['this month', 'today', 'last month']);
    expect(upcoming[0]).toMatchObject({ artistName: BOC.name, monitored: true, out: false, status: { kind: 'requested' }, releaseDate: '2026-05-20' });
    expect(upcoming[2]!.status).toEqual({ kind: 'available' });
  });

  it('is written as a calendar file, with days only and long lines folded', async () => {
    const { app, db } = await setup();
    const title = `One; two, three \\ four\n${'é'.repeat(60)}`;
    seedAlbum(db, GEOGADDI, { title, releaseDate: '2026-05-31', type: 'Album', addedAt: new Date('2026-01-02T03:04:05Z') });
    seedAlbum(db, BOC.albums[0]!.mbid, { releaseDate: '2026-06', type: 'Album' });
    const ics = app.calendar.ics('https://music.example.com', NOW);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    const lines = ics.split('\r\n');
    expect(lines.pop()).toBe('');
    for (const line of lines) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    const unfolded = ics.replaceAll('\r\n ', '').split('\r\n');
    expect(unfolded).toContain('DTSTAMP:20260102T030405Z');
    expect(unfolded).toContain('DTSTART;VALUE=DATE:20260531');
    expect(unfolded).toContain('DTEND;VALUE=DATE:20260601');
    expect(unfolded).toContain(`SUMMARY:${BOC.name}: One\\; two\\, three \\\\ four\\n${'é'.repeat(60)}`);
    expect(unfolded).toContain(`URL:https://music.example.com/album/${GEOGADDI}`);
    expect(app.calendar.ics(null, NOW)).not.toContain('URL:');
  });
});

describe('the calendar feed', () => {
  it('works without signing in, at an address that can be renewed and taken away', async () => {
    const { app, db, call } = await setup();
    seedAlbum(db, GEOGADDI, { releaseDate: '2999-01-01', type: 'Album' });
    expect((await call('GET', '/calendar/feed')).json()).toEqual({ path: null });
    const first = (await call('POST', '/calendar/feed')).json<CalendarFeed>().path!;
    expect((await call('GET', '/calendar/feed')).json()).toEqual({ path: first });
    // Kept encrypted, like every other secret.
    const secret = /feed\/(.+)\.ics$/.exec(first)![1]!;
    expect(JSON.stringify(db.select().from(settings).all())).not.toContain(secret);

    const open = (path: string) => app.inject({ method: 'GET', url: `/${path}` });
    const res = await open(first);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(res.body).toContain(`UID:${GEOGADDI}@offbeat`);

    const second = (await call('POST', '/calendar/feed')).json<CalendarFeed>().path!;
    expect((await open(first)).statusCode).toBe(404);
    expect((await open(second)).statusCode).toBe(200);
    expect((await call('DELETE', '/calendar/feed')).json()).toEqual({ path: null });
    expect((await open(second)).statusCode).toBe(404);
    // Neither an empty nor a made-up secret stands in for a missing one.
    for (const token of ['1-', '1', '-', '1-x', '99-x']) expect((await open(`api/v1/calendar/feed/${token}.ics`)).statusCode).toBe(404);
  });

  it('stops when its user is gone', async () => {
    const { app, db, call } = await setup();
    const { path } = (await call('POST', '/calendar/feed')).json<CalendarFeed>();
    db.delete(users).where(eq(users.id, 1)).run();
    expect((await app.inject({ method: 'GET', url: `/${path}` })).statusCode).toBe(404);
  });

  it('stops when its user gets another password', async () => {
    const { app, call } = await setup();
    const { path } = (await call('POST', '/calendar/feed')).json<CalendarFeed>();
    app.db.update(users).set({ passwordHash: await hashPassword('the old password') }).where(eq(users.id, 1)).run();
    expect((await call('PUT', '/account/password', { currentPassword: 'the old password', newPassword: 'quite another password' })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/${path}` })).statusCode).toBe(404);
  });

  it('opens nothing else, and never shows up in the logs', async () => {
    let logged = '';
    const stream = new Writable({ write: (chunk, _encoding, done) => ((logged += String(chunk)), done()) });
    const { app, call } = await setup({ logger: { level: 'info', stream } });
    const path = (await call('POST', '/calendar/feed')).json<CalendarFeed>().path!;
    await app.inject({ method: 'GET', url: `/${path}` });
    await app.inject({ method: 'GET', url: `/${path}x` });
    expect(logged).toContain('/api/v1/calendar/feed');
    expect(logged).not.toContain(path.slice(-20, -4));
    expect((await app.inject({ method: 'GET', url: '/api/v1/calendar' })).statusCode).toBe(401);
    expect((await call('GET', '/calendar')).json<CalendarResponse>()).toEqual({ upcoming: [], recent: [] });
  });
});
