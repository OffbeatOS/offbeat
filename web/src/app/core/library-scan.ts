import { Injectable, computed, inject, signal } from '@angular/core';
import type { ScanStatus } from '@offbeat/shared';
import { Api } from './api';

/** While a scan runs, ask how it is going this often. */
const POLL_MS = 2000;
const NEVER: ScanStatus = { state: 'never', scanned: 0, total: null, matched: 0, unmatched: 0, finishedAt: null, error: null };

/** How the scan of the music folders is going, shared by Library and Settings so only one thing polls. */
@Injectable({ providedIn: 'root' })
export class LibraryScan {
  private readonly api = inject(Api);
  private poll: ReturnType<typeof setTimeout> | undefined;
  private watchers = 0;

  /** Null until first asked. */
  readonly status = signal<ScanStatus | null>(null);
  readonly running = computed(() => this.status()?.state === 'running');

  /** Follows the scan until the returned function is called. */
  watch(): () => void {
    this.watchers++;
    void this.load();
    return () => {
      this.watchers--;
      if (this.watchers === 0) clearTimeout(this.poll);
    };
  }

  async start(): Promise<void> {
    await this.api.post('library/scan');
    this.began();
  }

  /** A scan was just asked for: shows it at once, before the server has counted anything. */
  began(): void {
    if (!this.running()) this.status.set({ ...(this.status() ?? NEVER), state: 'running', scanned: 0, total: null, error: null });
    this.schedule();
  }

  private async load(): Promise<void> {
    try {
      this.status.set(await this.api.get<ScanStatus>('library/scan'));
    } catch {
      // Keep what is shown; while a scan runs, the next poll asks again.
    }
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.poll);
    if (this.watchers > 0 && this.running()) this.poll = setTimeout(() => void this.load(), POLL_MS);
  }
}

/** "1,240 of 8,000 files", or "Looking for files" before the total is known. */
export function scanProgress(status: ScanStatus): string {
  const n = (value: number) => value.toLocaleString();
  if (status.total === null) return status.scanned ? `${n(status.scanned)} files so far` : 'Looking for files';
  return `${n(status.scanned)} of ${n(status.total)} files`;
}
