import { AsyncLocalStorage } from 'node:async_hooks';
import type * as Fs from 'node:fs/promises';
import { afterEach } from 'vitest';
import type { FileStore } from '../src/music/files.js';

type Watch = ((op: string, ...paths: string[]) => void) | null;
/** Makes a disk operation fail, or act, when a test says so. Needs `vi.mock('node:fs/promises', ...)` with `breakable` in the test file. */
export const disk = { before: null as Watch, after: null as Watch };
afterEach(() => {
  disk.before = null;
  disk.after = null;
});

/** Which pretended process is at work. Once it is dead, nothing it asks of the disk happens or answers, however late it asks. */
const life = new AsyncLocalStorage<{ dead: boolean }>();
const never = () => new Promise<never>(() => undefined);
const mortal = (call: (...args: unknown[]) => unknown) => (...args: unknown[]) => (life.getStore()?.dead ? never() : call(...args));

const OPS = ['copyFile', 'link', 'rename', 'unlink', 'rm', 'mkdir', 'access', 'statfs'] as const;

/** `node:fs/promises`, with every operation that changes the disk going past `disk` first. */
export function breakable(real: typeof Fs) {
  const wrap = (op: (typeof OPS)[number]) => async (...args: unknown[]) => {
    const paths = args.filter((a) => typeof a === 'string');
    disk.before?.(op, ...paths);
    const result = await (real[op] as (...a: unknown[]) => Promise<unknown>)(...args);
    disk.after?.(op, ...paths);
    return result;
  };
  /** Writing goes past `disk` too: as 'write' and 'sync', with the path of the file. */
  const open = async (file: string, ...args: unknown[]) => {
    disk.before?.('open', file);
    const handle = await (real.open as (...a: unknown[]) => Promise<Fs.FileHandle>)(file, ...args);
    disk.after?.('open', file);
    return new Proxy(handle, {
      get(target, name) {
        const value = Reflect.get(target, name, target) as unknown;
        if (typeof value !== 'function') return value;
        const method = mortal(value.bind(target) as (...a: unknown[]) => unknown) as (...a: unknown[]) => Promise<unknown>;
        if (name !== 'write' && name !== 'sync') return method;
        return async (...a: unknown[]) => {
          disk.before?.(name, file);
          const result = await method(...a);
          disk.after?.(name, file);
          return result;
        };
      },
    });
  };
  const all = { ...real, ...Object.fromEntries(OPS.map((op) => [op, wrap(op)])), open };
  const mocked = Object.fromEntries(
    Object.entries(all).map(([name, value]) => [name, typeof value === 'function' ? mortal(value as (...args: unknown[]) => unknown) : value]),
  );
  return { ...mocked, default: mocked };
}

export const fail = (code: string) => {
  throw Object.assign(new Error(code), { code });
};

/** Fails the nth time an operation is asked for. */
export const failAt = (op: string, n: number, code = 'EIO') => {
  let seen = 0;
  disk.before = (now) => {
    if (now === op && ++seen === n) fail(code);
  };
};

/**
 * Runs work until the nth time a disk operation is done, then freezes it for
 * good, as a kill would: nothing more reaches the disk, and nothing is undone.
 * Give it a store of its own. Answers false when the work ended before that.
 */
export async function killedAt(dying: FileStore, op: string, n: number, work: (store: FileStore) => Promise<unknown>): Promise<boolean> {
  (dying.changes as unknown as { takeBack: () => Promise<void> }).takeBack = () => new Promise(() => undefined);
  let seen = 0;
  const self = { dead: false };
  const killed = await new Promise<boolean>((resolve) => {
    disk.after = (now) => {
      if (now !== op || ++seen !== n) return;
      self.dead = true;
      // Lets what does not touch the disk settle first.
      setTimeout(() => resolve(true), 30);
    };
    const over = () => {
      if (seen < n) resolve(false);
    };
    void life.run(self, () => work(dying)).then(over, over);
  });
  disk.before = null;
  disk.after = null;
  return killed;
}
