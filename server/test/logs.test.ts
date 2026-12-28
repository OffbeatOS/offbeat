import type { LogsResponse } from '@offbeat/shared';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LogStore, withoutSecrets } from '../src/logs.js';
import { acquisitionApp } from './acquisition-setup.js';
import { tempFolder } from './music-helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0)) await run();
});
const line = (level: number, msg: string, more: object = {}) => `${JSON.stringify({ level, time: 1_798_430_000_000, pid: 1, hostname: 'x', ...more, msg })}\n`;

describe('the logs', () => {
  it('go to standard output and a file, without the requests of every page, and are there after a restart', () => {
    const dir = tempFolder();
    const out: string[] = [];
    const store = new LogStore(dir, { write: (text) => out.push(text) });
    store.write(line(30, 'incoming request', { req: { url: '/' } }));
    store.write(line(30, 'Checked for new posts', { posts: 3 }));
    store.write(line(50, 'It broke', { err: { message: 'oh', stack: 'Error: oh\n at x' } }));
    expect(out).toHaveLength(3);
    const again = new LogStore(dir, { write: () => undefined });
    expect(again.list().map((e) => [e.level, e.message, e.details])).toEqual([
      ['error', 'It broke', 'Error: oh\n at x'],
      ['info', 'Checked for new posts', 'posts: 3'],
    ]);
    expect(again.list({ level: 'warn' })).toHaveLength(1);
    expect(again.list({ text: 'POSTS: 3' })).toHaveLength(1);
    expect(again.text().split('\n')).toHaveLength(3);
  });

  it('never take more room than two files', () => {
    const dir = tempFolder();
    const store = new LogStore(dir, { write: () => undefined }, 2000);
    for (let i = 0; i < 100; i++) store.write(line(30, `Entry ${i}`));
    const file = path.join(dir, 'offbeat.log');
    expect(readFileSync(file).length).toBeLessThanOrEqual(2000);
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(existsSync(`${file}.2`)).toBe(false);
    expect(store.text()).toContain('Entry 99');
    expect(store.list()[0]!.message).toBe('Entry 99');
  });

  it('hold no keys or passwords, and stay readable', () => {
    for (const [text, secret] of [
      ['GET http://x/api?t=search&apikey=abc123&q=a', 'abc123'],
      ['http://sam:hunter2@host/x', 'hunter2'],
      ['{"password":"hunter2"}', 'hunter2'],
      ['{"msg":"{\\"apiKey\\":\\"abc123\\"}"}', 'abc123'],
      ['Authorization: Bearer abc123', 'abc123'],
    ] as const) expect(withoutSecrets(text), text).not.toContain(secret);
    const kept = '{"token":null,"password":true,"album":"Token of Love"}';
    expect(JSON.parse(withoutSecrets(kept))).toEqual(JSON.parse(kept));
  });

  it('are for admins, who can also download them', async () => {
    const logs = new LogStore(null, { write: () => undefined });
    logs.write(line(40, 'Something odd'));
    const { app, call } = await acquisitionApp(cleanup, { logs });
    expect((await call('GET', '/logs?level=warn')).json<LogsResponse>().entries).toMatchObject([{ level: 'warn', message: 'Something odd' }]);
    expect((await call('GET', '/logs?level=loud')).statusCode).toBe(400);
    const file = await call('GET', '/logs/file');
    expect(file.headers['content-disposition']).toContain('offbeat.log');
    expect(file.body).toContain('Something odd');
    expect((await app.inject('/api/v1/logs')).statusCode).toBe(401);
  });
});
