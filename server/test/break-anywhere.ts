import type { FileStore } from '../src/music/files.js';
import { disk, failAt, killedAt } from './broken-disk.js';
import type { Library } from './manage-helpers.js';

/**
 * Like `survives`, for work made of several small changes: a failure or a kill
 * keeps the ones that were done. `check` must hold wherever it was cut short,
 * and doing the work again must finish it, which is what `finished` looks at.
 */
export async function breaksAnywhere<L extends Library>(
  make: () => Promise<L>,
  change: (store: FileStore, lib: L) => Promise<unknown>,
  { check, finished, ops, before = () => undefined }: { check: (lib: L, when: string) => void; finished: (lib: L) => void; ops: string[]; before?: () => void },
): Promise<{ broken: number; killed: number }> {
  let broken = 0;
  let killed = 0;
  for (const op of ops) {
    for (let n = 1; n < 80; n++) {
      const lib = await make();
      before();
      const usual = disk.before;
      failAt(op, n);
      const failing = disk.before!;
      disk.before = (now, ...paths) => {
        usual?.(now, ...paths);
        failing(now, ...paths);
      };
      const failed = await change(lib.store, lib).then(
        () => false,
        () => true,
      );
      disk.before = usual;
      if (failed) broken++;
      check(lib, `${op} ${n} failing`);
      await change(lib.store, lib);
      finished(lib);
      disk.before = null;

      const other = await make();
      before();
      const reached = await killedAt(other.another(), op, n, (store) => change(store, other));
      before();
      await other.another().changes.exclusive(async () => undefined);
      if (reached) killed++;
      check(other, `${op} ${n} killed`);
      await change(other.another(), other);
      finished(other);
      disk.before = null;
      if (!failed && !reached) break;
    }
  }
  return { broken, killed };
}
