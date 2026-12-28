import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnmatchedFile } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { LibraryScan, scanProgress } from '../../core/library-scan';
import { timeAgo } from '../../shared/format';
import { libraryPartStyles } from './library-parts';

/** Rows rendered at first, and with each Show More: a badly tagged library can have thousands. */
const BATCH = 100;

/** How the last scan went or is going, Scan Now, and the files that belong to no album. */
@Component({
  selector: 'ob-library-scan-panel',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      .status {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 14px 16px;
        border-radius: var(--radius-input);
        background: var(--surface);
        border: 1px solid var(--border-sidebar);
      }

      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
      }

      .what {
        display: flex;
        flex-direction: column;
        gap: 3px;
        font-size: 14px;
        font-weight: 500;
      }

      .track {
        height: 3px;
        border-radius: 2px;
        background: var(--track);
        overflow: hidden;

        span {
          display: block;
          height: 3px;
          border-radius: 2px;
          background: var(--status-progress);
          transition: width 400ms ease;
        }
      }

      ul {
        list-style: none;
        margin: 0;
        padding: 0;
        border-top: 1px solid var(--divider);
      }

      li {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 0;
        border-bottom: 1px solid var(--divider);
      }

      @media (prefers-reduced-motion: reduce) {
        .track span {
          transition: none;
        }
      }
    `,
  ],
  template: `
    <div class="head">
      <h3>Scan</h3>
      <p>
        Scanning finds new, changed, and removed files. The first scan is slow, because every artist is looked up on
        MusicBrainz, which answers one request a second. Later scans only look at what changed.
      </p>
    </div>
    @if (scan.status(); as s) {
      <div class="status">
        <div class="row">
          <div class="what" role="status">
            {{ headline() }}
            @if (detail()) {
              <span class="note">{{ detail() }}</span>
            }
            @if (s.state === 'failed') {
              <span class="error">{{ s.error }}</span>
            }
          </div>
          <button class="btn btn-outline btn-sm" type="button" [disabled]="scan.running() || starting()" (click)="start()">
            {{ scan.running() ? 'Scanning' : starting() ? 'Starting' : 'Scan Now' }}
          </button>
        </div>
        @if (percent(); as width) {
          <div class="track" aria-hidden="true"><span [style.width.%]="width"></span></div>
        }
      </div>
    }
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }

    @if (unmatchedCount() > 0) {
      <div class="head">
        <h3>Files without an album</h3>
        <p>
          Offbeat could not tell which album {{ unmatchedCount() === 1 ? 'this file belongs' : 'these files belong' }} to. Choose
          the album yourself, or correct the artist and album tags and scan again.
        </p>
      </div>
      <div class="actions">
        <a class="btn btn-outline btn-sm" routerLink="/manage/import">Choose Albums</a>
        <button class="btn btn-outline btn-sm" type="button" [attr.aria-expanded]="!!files()" [disabled]="loadingFiles()" (click)="toggleFiles()">
          {{ files() ? 'Hide' : 'Show' }} {{ unmatchedCount().toLocaleString() }} {{ unmatchedCount() === 1 ? 'file' : 'files' }}
        </button>
      </div>
      @if (files(); as list) {
        <ul>
          @for (file of list.slice(0, shown()); track file.id) {
            <li>
              <span class="mono">{{ file.path }}</span>
              <span class="note">{{ tags(file) }}</span>
            </li>
          }
        </ul>
        @if (list.length > shown()) {
          <div class="actions">
            <button class="btn btn-ghost btn-sm" type="button" (click)="more()">Show More</button>
          </div>
        }
      }
    }
  `,
})
export class LibraryScanPanel {
  private readonly api = inject(Api);
  protected readonly scan = inject(LibraryScan);

  protected readonly starting = signal(false);
  protected readonly error = signal('');
  protected readonly files = signal<UnmatchedFile[] | null>(null);
  protected readonly loadingFiles = signal(false);
  protected readonly shown = signal(BATCH);

  /** Counted while scanning, so only a finished scan's number says how many there are. */
  protected readonly unmatchedCount = computed(() => (this.scan.running() ? 0 : (this.scan.status()?.unmatched ?? 0)));

  protected readonly headline = computed(() => {
    const s = this.scan.status();
    if (!s || s.state === 'never') return 'Not scanned yet';
    if (s.state === 'running') return 'Scanning';
    if (s.state === 'failed') return 'The last scan stopped early';
    return s.finishedAt ? `Scanned ${timeAgo(s.finishedAt)}` : 'Scanned';
  });

  protected readonly detail = computed(() => {
    const s = this.scan.status();
    if (!s || s.state === 'never') return '';
    if (s.state === 'running') return scanProgress(s);
    return `${s.matched.toLocaleString()} ${s.matched === 1 ? 'file' : 'files'} in albums, ${s.unmatched.toLocaleString()} without one`;
  });

  /** At least a sliver, so it reads as started. */
  protected readonly percent = computed(() => {
    const s = this.scan.status();
    return s?.state === 'running' && s.total ? Math.max(2, Math.min(100, (s.scanned / s.total) * 100)) : null;
  });

  constructor() {
    inject(DestroyRef).onDestroy(this.scan.watch());
    // A new scan makes the open list out of date.
    effect(() => {
      if (this.scan.running()) this.files.set(null);
    });
  }

  protected tags(file: UnmatchedFile): string {
    const parts = [file.artist, file.album, file.title].filter(Boolean);
    return parts.length ? `Tagged ${parts.join(', ')}` : 'No tags';
  }

  protected more() {
    this.shown.update((n) => n + BATCH);
  }

  protected async start() {
    this.starting.set(true);
    await this.run(() => this.scan.start());
    this.starting.set(false);
  }

  protected async toggleFiles() {
    if (this.files()) {
      this.files.set(null);
      return;
    }
    this.loadingFiles.set(true);
    this.shown.set(BATCH);
    await this.run(async () => this.files.set(await this.api.get<UnmatchedFile[]>('library/unmatched')));
    this.loadingFiles.set(false);
  }

  private async run(action: () => Promise<void>) {
    this.error.set('');
    try {
      await action();
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    }
  }
}
