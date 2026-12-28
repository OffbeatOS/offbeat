import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import type { LogEntry, LogLevel, LogsResponse } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { SettingsSection } from './settings-section';

const REFRESH_MS = 5000;
const TYPING_MS = 300;

/** Settings, Logs: what Offbeat noted about its own work, newest first. */
@Component({
  selector: 'ob-logs-settings',
  imports: [SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .bar {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
    }

    .bar .input[type='search'] {
      flex: 1 1 220px;
      min-width: 0;
    }

    ul {
      margin: 0;
      padding: 0;
      list-style: none;
      border-top: 1px solid var(--divider);
    }

    li {
      display: grid;
      grid-template-columns: 150px 70px minmax(0, 1fr);
      gap: 4px 16px;
      padding: 10px 0;
      border-bottom: 1px solid var(--divider);
      font-size: 14px;
      line-height: 1.45;
    }

    .quiet,
    summary {
      font-size: 13px;
      color: var(--text-3);
    }

    .what {
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .bad {
      color: var(--status-failed);
    }

    summary {
      cursor: pointer;
    }

    pre {
      margin: 6px 0 0;
      font-size: 12px;
      line-height: 1.5;
      color: var(--text-2);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    @media (max-width: 767px) {
      li {
        grid-template-columns: minmax(0, 1fr) auto;
      }

      .what {
        grid-column: 1 / -1;
      }

      summary {
        min-height: var(--touch-target);
        align-content: center;
      }
    }
  `,
  template: `
    <ob-settings-section heading="Logs" description="What Offbeat has been doing, newest first. Keys and passwords are left out, but folders and addresses are not, so look through it before you share it.">
      <div class="bar">
        <span class="select">
          <select class="input" aria-label="What to show" (change)="choose($event)">
            <option value="debug">Everything</option>
            <option value="warn">Problems</option>
            <option value="error">Errors</option>
          </select>
        </span>
        <input class="input" type="search" placeholder="Search" aria-label="Search the logs" autocomplete="off" (input)="type($event)" />
        <a class="btn btn-ghost" href="api/v1/logs/file" download="offbeat.log">Download</a>
      </div>
      @if (error()) {
        <p class="bad" role="alert">{{ error() }}</p>
      }
      @if (entries(); as list) {
        <ul>
          @for (entry of list; track entry.id) {
            <li>
              <time class="quiet" [attr.datetime]="entry.at">{{ when(entry.at) }}</time>
              <span class="quiet" [class.bad]="entry.level === 'error' || entry.level === 'warn'">{{ names[entry.level] }}</span>
              <div class="what">
                {{ entry.message }}
                @if (entry.details) {
                  <details>
                    <summary>Details</summary>
                    <pre>{{ entry.details }}</pre>
                  </details>
                }
              </div>
            </li>
          } @empty {
            <li><span class="what">Nothing to show.</span></li>
          }
        </ul>
      }
    </ob-settings-section>
  `,
})
export class LogsSettings {
  private readonly api = inject(Api);
  protected readonly entries = signal<LogEntry[] | null>(null);
  protected readonly error = signal('');
  protected readonly names: Record<LogLevel, string> = { debug: 'Detail', info: 'Info', warn: 'Problem', error: 'Error' };
  private level: LogLevel = 'debug';
  private text = '';
  private asked = 0;
  private typing: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    void this.load();
    const timer = setInterval(() => {
      if (!document.hidden) void this.load();
    }, REFRESH_MS);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      clearTimeout(this.typing);
    });
  }

  protected choose(event: Event) {
    this.level = (event.target as HTMLSelectElement).value as LogLevel;
    void this.load();
  }

  protected type(event: Event) {
    this.text = (event.target as HTMLInputElement).value;
    clearTimeout(this.typing);
    this.typing = setTimeout(() => void this.load(), TYPING_MS);
  }

  protected when(iso: string): string {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  private async load() {
    const mine = ++this.asked;
    try {
      const { entries } = await this.api.get<LogsResponse>(`logs?${new URLSearchParams({ level: this.level, q: this.text.trim() })}`);
      // A slower answer to an earlier question must not replace this one.
      if (mine !== this.asked) return;
      this.entries.set(entries);
      this.error.set('');
    } catch (error) {
      if (mine === this.asked) this.error.set(error instanceof ApiError ? error.message : 'Something went wrong');
    }
  }
}
