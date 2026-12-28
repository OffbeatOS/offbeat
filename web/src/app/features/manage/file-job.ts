import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import type { FileJob, FileJobView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { count, manageStyles } from './manage-parts';

const POLL_MS = 1000;

/**
 * Follows a long change to files on the server. It goes on without the page,
 * so opening the panel again finds it. Call from a field initializer.
 */
export function followJob(kind: FileJob['kind'], mbid: () => string, ended: () => void) {
  const api = inject(Api);
  const job = signal<FileJob | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  inject(DestroyRef).onDestroy(() => {
    gone = true;
    clearTimeout(timer);
  });
  const isOurs = (seen: FileJob | null): seen is FileJob => seen?.kind === kind && seen.mbid === mbid();
  const again = () => {
    clearTimeout(timer);
    if (!gone) timer = setTimeout(() => void look(), POLL_MS);
  };
  const look = async () => {
    let seen: FileJob | null;
    try {
      seen = (await api.get<FileJobView>('manage/job')).job;
    } catch (error) {
      // A lost connection says nothing about the work. Being signed out does.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) return;
      return again();
    }
    if (gone) return;
    // Gone when Offbeat was started again meanwhile. What was done by then is still done.
    job.set(isOurs(seen) ? seen : null);
    if (job()?.state === 'running') again();
    else ended();
  };
  return {
    job: job.asReadonly(),
    running: computed(() => job()?.state === 'running'),
    /** Shows one that is running already, from an earlier visit. */
    async resume() {
      const { job: seen } = await api.get<FileJobView>('manage/job');
      if (!isOurs(seen) || seen.state !== 'running') return;
      job.set(seen);
      again();
    },
    follow(view: FileJobView) {
      job.set(view.job);
      again();
    },
    async stop() {
      await api.post<FileJobView>('manage/job/stop', {}).catch(() => undefined);
    },
  };
}

const MAX_SHOWN = 20;

/** How far a long change is, and how it ended. */
@Component({
  selector: 'ob-file-job',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      progress {
        appearance: none;
        width: 100%;
        height: 6px;
        border: 0;
        border-radius: 3px;
        overflow: hidden;
        background: var(--track);
      }

      progress::-webkit-progress-bar {
        background: var(--track);
      }

      progress::-webkit-progress-value {
        background: var(--accent);
      }

      progress::-moz-progress-bar {
        background: var(--accent);
      }

      .left li {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 0;
        border-top: 1px solid var(--divider);
      }
    `,
  ],
  template: `
    @let it = job();
    @if (it.state === 'running') {
      <progress [value]="it.done" [max]="it.total || 1" [attr.aria-label]="doing()"></progress>
      <p class="note" role="status">{{ it.total ? doing() + ', ' + it.done + ' of ' + files(it.total) : 'Checking the files' }}. You can leave this page. It goes on without it.</p>
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="stopped.emit()">Stop</button>
      </div>
    } @else {
      <p class="note" role="status">{{ result() }}</p>
      @if (it.error) {
        <p class="error" role="alert">{{ it.error }}</p>
      }
    }
    @if (it.leftOut) {
      <p class="note">{{ files(it.leftOut) }} stayed as {{ it.leftOut === 1 ? 'it was' : 'they were' }}.</p>
      <ul class="left">
        @for (file of it.left.slice(0, max); track file.path) {
          <li>
            <span class="path">{{ file.path }}</span>
            <span class="note">{{ file.problem }}</span>
          </li>
        }
      </ul>
    }
  `,
})
export class FileJobProgress {
  readonly job = input.required<FileJob>();
  /** What is happening, like "Moving". */
  readonly doing = input.required<string>();
  /** What was done, like "moved". */
  readonly did = input.required<string>();
  readonly stopped = output<void>();

  protected readonly max = MAX_SHOWN;
  protected readonly files = (n: number) => count(n, 'file');
  protected readonly result = computed(() => {
    const { state, done, leftOut, total } = this.job();
    const changed = done - leftOut;
    const said = `${count(changed, 'file was', 'files were')} ${this.did()}.`;
    return state === 'done' ? said : `${said} ${state === 'stopped' ? 'It was stopped before the rest' : 'It ended before the rest'}${total ? ` (${count(total - done, 'file')})` : ''}.`;
  });
}
