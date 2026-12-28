import type { AboutResponse, CreatedUser } from '@offbeat/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { VERSION } from '../src/version.js';
import { GEOGADDI, acquisitionApp } from './acquisition-setup.js';
import { seedAlbum } from './fake-music.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0)) await run();
});

const jobOf = (about: AboutResponse, id: string) => about.system!.jobs.find((job) => job.id === id)!;

describe('GET /about', () => {
  it('tells an admin how the installation is doing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'offbeat-about-'));
    const db = openDatabase(path.join(dir, 'offbeat.db'));
    const { app, call } = await acquisitionApp(cleanup, { db, config: { baseUrl: '', trustProxy: false, logLevel: 'error', ffmpegPath: 'no-such-ffmpeg' } });
    cleanup.push(async () => {
      if (db.$client.open) db.$client.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await app.discovery.refreshAll();
    const about = (await call('GET', '/about')).json<AboutResponse>();
    expect(about.version).toBe(VERSION);
    expect(Date.parse(about.startedAt)).toBeLessThanOrEqual(Date.now());
    expect(about.system).toMatchObject({ ffmpeg: null, disks: [{ path: dir, use: 'config', problem: null }] });
    expect(about.system!.databaseBytes).toBeGreaterThan(10_000);
    expect(about.system!.disks[0]!.freeBytes).toBeGreaterThan(0);
    expect(jobOf(about, 'discovery').lastRunAt).not.toBeNull();
    expect(jobOf(about, 'metadata')).toMatchObject({ lastRunAt: null, lastSuccessAt: null, error: null });
  });

  it('tells a member the version only', async () => {
    const { app, call } = await acquisitionApp(cleanup, { connect: false });
    const { temporaryPassword } = (await call('POST', '/users', { username: 'reader', role: 'user', permissions: [] })).json<CreatedUser>();
    const login = (password: string) => app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'reader', password } });
    const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `offbeat_session=${res.cookies.find((c) => c.name === 'offbeat_session')!.value}`;
    const cookie = cookieOf(await login(temporaryPassword));
    const changed = await app.inject({
      method: 'PUT',
      url: '/api/v1/account/password',
      headers: { cookie },
      payload: { currentPassword: temporaryPassword, newPassword: `${temporaryPassword}-mine` },
    });
    expect(changed.statusCode).toBe(204);
    const res = await app.inject({ method: 'GET', url: '/api/v1/about', headers: { cookie } });
    expect(res.json()).toMatchObject({ version: VERSION, system: null });
  });

  it('keeps the last success of a job, and says what went wrong without addresses', async () => {
    const { app, db, call, prowlarr } = await acquisitionApp(cleanup);
    const { id } = seedAlbum(db, GEOGADDI);
    prowlarr.state.results = () => [];
    app.acquisition.search([id]);
    await app.acquisition.idle();
    const well = jobOf((await call('GET', '/about')).json<AboutResponse>(), 'album-searches');
    expect(well).toMatchObject({ error: null, lastSuccessAt: well.lastRunAt });
    prowlarr.state.results = () => 500;
    app.acquisition.search([id]);
    await app.acquisition.idle();
    const badly = jobOf((await call('GET', '/about')).json<AboutResponse>(), 'album-searches');
    expect(badly.lastSuccessAt).toBe(well.lastSuccessAt);
    expect(badly.error).toContain('the indexers did not answer properly');
    expect(badly.error).not.toContain('127.0.0.1');
  });
});
