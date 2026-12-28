import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { FileJobView, TagPlan, WriteTagsRequest } from '@offbeat/shared';
import { Api } from '../../core/api';
import { formatBytes } from '../../shared/format';
import { FileJobProgress, followJob } from './file-job';
import { count, manageStyles, worker } from './manage-parts';

const BATCH = 50;

/** Shows what the library would change in the tags of files, and writes it. */
@Component({
  selector: 'ob-tags-panel',
  imports: [FileJobProgress],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      .files > li {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 10px 0;
        border-top: 1px solid var(--divider);
      }

      summary {
        cursor: pointer;
      }

      dl {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
        gap: 6px 14px;
        margin: 10px 0 4px;
        font-size: 13px;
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

      del {
        color: var(--text-3);
      }
    `,
  ],
  template: `
    <div class="panel" role="group" aria-label="Write tags">
      <h3>Write Tags</h3>
      <p class="note">
        Puts what your library knows into the files, so other players show the same: titles, artists, album, numbers, date, and MusicBrainz ids. The sound is not touched. Other tags stay, unless you choose to
        remove them.
      </p>
      @if (jobs.job(); as job) {
        <ob-file-job [job]="job" doing="Writing" did="written" (stopped)="jobs.stop()" />
      }
      @if (!jobs.running()) {
        <label class="choice">
          <input type="checkbox" [checked]="cover()" [disabled]="work.busy()" (change)="cover.set($any($event.target).checked); load()" />
          <span>Add a cover to files without a picture</span>
        </label>
        <label class="choice">
          <input type="checkbox" [checked]="clear()" [disabled]="work.busy()" (change)="clear.set($any($event.target).checked); load()" />
          <span>
            Remove all other tags
            <span class="note">Comments, genres, volume levels, and anything else that Offbeat does not write. Pictures stay.</span>
          </span>
        </label>
        @if (plan(); as p) {
          @if (p.files.length) {
            <p class="note" role="status">{{ summary() }}</p>
            <ul class="files">
              @for (file of p.files.slice(0, shown()); track file.id; let first = $first) {
                <li>
                  @if (file.problem) {
                    <span class="path">{{ file.path }}</span>
                    <span class="error">Stays as it is. {{ file.problem }}</span>
                  } @else {
                    <details [open]="first">
                      <summary>
                        <span class="path">{{ file.path }}</span>
                        <span class="note">, {{ changes(file.changes.length) }}</span>
                      </summary>
                      <dl>
                        @for (change of file.changes; track $index) {
                          <dt>{{ change.name }}</dt>
                          <dd>
                            @if (change.from) {
                              <span class="visually-hidden">From </span><del>{{ change.from }}</del>&ngsp;
                            }
                            @if (change.to) {
                              <span class="visually-hidden">To </span>{{ change.to }}
                            } @else {
                              <span class="note">removed</span>
                            }
                          </dd>
                        }
                      </dl>
                    </details>
                  }
                </li>
              }
            </ul>
            @if (p.files.length > shown()) {
              <div class="actions">
                <button class="btn btn-ghost btn-sm" type="button" (click)="more()">Show More</button>
              </div>
            }
          } @else {
            <p class="note" role="status">{{ p.unchanged ? 'Every file says this already.' : 'There are no files to write to.' }}</p>
          }
        } @else if (!work.error()) {
          <p class="note" role="status">Reading the files</p>
        }
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="closed.emit()">Close</button>
        @if (!jobs.running()) {
          @if (work.error()) {
            <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="load()">Look Again</button>
          } @else if (ready()) {
            <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="write()">Write to {{ files(ready()) }}</button>
          }
        }
      </div>
    </div>
  `,
})
export class TagsPanel implements OnInit {
  private readonly api = inject(Api);
  readonly kind = input.required<'artists' | 'albums'>();
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  readonly written = output<void>();

  protected readonly work = worker();
  protected readonly cover = signal(true);
  protected readonly clear = signal(false);
  protected readonly plan = signal<TagPlan | null>(null);
  protected readonly shown = signal(BATCH);
  protected readonly jobs = followJob('tags', this.mbid, () => {
    void this.load();
    this.written.emit();
  });
  protected readonly ready = computed(() => this.plan()?.files.filter((file) => !file.problem).length ?? 0);
  protected readonly summary = computed(() => {
    const plan = this.plan();
    if (!plan) return '';
    const ready = this.ready();
    const left = plan.files.length - ready;
    return [
      ready ? `${count(ready, 'file changes', 'files change')}. Each is written anew and checked, and the old one goes to the recycle folder (${plan.recycleFolders.join(', ')}). That takes ${formatBytes(plan.bytes)} until you empty it.` : '',
      left ? `${count(left, 'file is', 'files are')} left alone.` : '',
      plan.unchanged ? `${count(plan.unchanged, 'file says', 'files say')} this already.` : '',
    ]
      .filter(Boolean)
      .join(' ');
  });
  protected readonly files = (n: number) => count(n, 'File');
  protected readonly changes = (n: number) => count(n, 'change');

  ngOnInit() {
    void this.jobs
      .resume()
      .catch(() => undefined)
      .then(() => (this.jobs.running() ? undefined : this.load()));
  }

  protected more() {
    this.shown.update((n) => n + BATCH);
  }

  protected async load() {
    this.plan.set(null);
    this.shown.set(BATCH);
    await this.work.run(async () => this.plan.set(await this.api.get<TagPlan>(`${this.url()}?cover=${this.cover()}&clear=${this.clear()}`)));
  }

  protected async write() {
    const { token, cover, clear } = this.plan()!;
    const body: WriteTagsRequest = { token, cover, clear };
    await this.work.run(async () => this.jobs.follow(await this.api.post<FileJobView>(this.url(), body)));
  }

  private url() {
    return `manage/${this.kind()}/${this.mbid()}/tags`;
  }
}
