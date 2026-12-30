/** Most answers remembered. The ones that were used longest ago go first. */
const MOST = 5000;

/**
 * What Deezer answered, remembered only while Offbeat runs: Deezer's terms allow no copies and no
 * database of what it has. An answer that is too old is still used when Deezer does not give a new one.
 */
export class DeezerMemory {
  private readonly answers = new Map<string, { value: unknown; at: number }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(private readonly most = MOST) {}

  get<T>(key: string, maxAgeMs: number, fetch: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key);
    if (pending) return pending as Promise<T>;
    const run = this.load(key, maxAgeMs, fetch).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  /** An answer that is not too old, or undefined. */
  peek<T>(key: string, maxAgeMs: number): T | undefined {
    const known = this.answers.get(key);
    return known && Date.now() - known.at < maxAgeMs ? (known.value as T) : undefined;
  }

  private async load<T>(key: string, maxAgeMs: number, fetch: () => Promise<T>): Promise<T> {
    const known = this.answers.get(key);
    if (known && Date.now() - known.at < maxAgeMs) {
      this.remember(key, known);
      return known.value as T;
    }
    try {
      const value = await fetch();
      this.remember(key, { value, at: Date.now() });
      return value;
    } catch (error) {
      if (!known) throw error;
      return known.value as T;
    }
  }

  private remember(key: string, answer: { value: unknown; at: number }) {
    this.answers.delete(key);
    this.answers.set(key, answer);
    if (this.answers.size > this.most) this.answers.delete(this.answers.keys().next().value!);
  }
}
