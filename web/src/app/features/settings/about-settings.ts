import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import type { AboutResponse } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { formatBytes, timeAgo } from '../../shared/format';
import { SettingsSection } from './settings-section';

/** Below this, downloads and backups start to fail. */
const LOW_BYTES = 5 * 1024 ** 3;

/** Settings, About: the version, and for admins how the installation is doing. */
@Component({
  selector: 'ob-about-settings',
  imports: [SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    section {
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-width: 720px;
    }

    h3 {
      font-size: 16px;
      font-weight: 600;
    }

    dl,
    ul {
      margin: 0;
      padding: 0;
      list-style: none;
      border-top: 1px solid var(--divider);
    }

    dl > div,
    li {
      display: grid;
      grid-template-columns: minmax(0, 220px) minmax(0, 1fr);
      gap: 4px 20px;
      padding: 12px 0;
      border-bottom: 1px solid var(--divider);
      font-size: 14px;
      line-height: 1.45;
    }

    dt {
      color: var(--text-3);
      overflow-wrap: anywhere;
    }

    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }

    li {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .name {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-weight: 500;
    }

    .quiet {
      font-size: 13px;
      font-weight: 400;
      color: var(--text-3);
    }

    p.quiet {
      max-width: 720px;
      line-height: 1.5;
    }

    .problem {
      font-size: 13px;
      color: var(--status-failed);
    }

    li .problem {
      grid-column: 1 / -1;
    }

    .links {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 20px;
      font-size: 14px;
    }

    .links a {
      text-decoration: underline;
      text-underline-offset: 2px;
    }

    @media (max-width: 767px) {
      dl > div {
        grid-template-columns: minmax(0, 1fr);
      }

      .links a {
        min-height: var(--touch-target);
        display: inline-flex;
        align-items: center;
      }
    }
  `,
  template: `
    <ob-settings-section heading="About" description="Version, and how this installation is doing.">
      @if (about(); as a) {
        <section>
          <dl>
            <div><dt>Version</dt><dd>{{ a.version }}</dd></div>
            <div><dt>Started</dt><dd>{{ timeAgo(a.startedAt) }}</dd></div>
            @if (a.system; as s) {
              <div><dt>Database</dt><dd>{{ s.databaseBytes === null ? 'Its size could not be read' : formatBytes(s.databaseBytes) }}</dd></div>
              <div>
                <dt>ffmpeg</dt>
                <dd>
                  @if (s.ffmpeg) {
                    Works, version {{ s.ffmpeg }}
                  } @else {
                    <span class="problem">Not found. Files your browser cannot play by itself will not play. Install ffmpeg, then restart Offbeat.</span>
                  }
                </dd>
              </div>
            }
          </dl>
        </section>
        @if (a.system; as s) {
          <section>
            <h3>Disk space</h3>
            <dl>
              @for (disk of s.disks; track disk.use + disk.path) {
                <div>
                  <dt>{{ disk.path }}</dt>
                  <dd>
                    {{ disk.freeBytes === null ? 'Unknown' : formatBytes(disk.freeBytes) + ' free' }}
                    <span class="quiet">{{ disk.use === 'config' ? 'Settings and database' : 'Music' }}</span>
                    @if (disk.problem) {
                      <div class="problem">{{ disk.problem }}</div>
                    } @else if (disk.freeBytes !== null && disk.freeBytes < low) {
                      <div class="problem">Almost full.</div>
                    }
                  </dd>
                </div>
              }
            </dl>
          </section>
          <section>
            <h3>Scheduled work</h3>
            <ul>
              @for (job of jobs(); track job.id) {
                <li>
                  <span class="name">{{ job.name }}<span class="quiet">{{ job.when }}</span></span>
                  <span class="quiet">{{ job.lastRunAt ? timeAgo(job.lastRunAt) : 'Not yet' }}</span>
                  @if (job.error) {
                    <span class="problem">{{ job.error }}{{ job.lastSuccessAt ? ' Last went well ' + timeAgo(job.lastSuccessAt) + '.' : '' }}</span>
                  }
                </li>
              }
            </ul>
          </section>
        }
        <p class="quiet">
          Offbeat comes with no music and no indexers. Only download and share music you have the right to: what you connect and download is
          your responsibility.
        </p>
        <div class="links">
          <a href="https://github.com/OffbeatOS/offbeat" target="_blank" rel="noopener noreferrer">Source code</a>
          <a href="https://github.com/OffbeatOS/offbeat/releases" target="_blank" rel="noopener noreferrer">What changed</a>
          <a href="https://github.com/OffbeatOS/offbeat/issues" target="_blank" rel="noopener noreferrer">Report a problem</a>
        </div>
      } @else if (error()) {
        <p class="problem" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class AboutSettings {
  private readonly api = inject(Api);
  protected readonly about = signal<AboutResponse | null>(null);
  protected readonly error = signal('');
  protected readonly jobs = computed(() => this.about()?.system?.jobs ?? []);
  protected readonly low = LOW_BYTES;
  protected readonly formatBytes = formatBytes;
  protected readonly timeAgo = (iso: string) => timeAgo(iso);

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      this.about.set(await this.api.get<AboutResponse>('about'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Something went wrong');
    }
  }
}
