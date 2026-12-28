import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { AlbumFile, RemoveFilesRequest } from '@offbeat/shared';
import { Api } from '../../core/api';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { formatBytes } from '../../shared/format';
import { count, manageStyles, worker } from './manage-parts';

/** The files of an album, and taking single ones out. */
@Component({
  selector: 'ob-files-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    manageStyles,
    `
      .pick {
        flex: none;
        width: 20px;
        height: 20px;
        accent-color: var(--accent);
      }
    `,
  ],
  template: `
    <div class="panel" role="group" aria-label="Files">
      <h3>Files</h3>
      @if (files(); as list) {
        <p class="note">{{ summary() }}</p>
        <ul class="rows">
          @for (file of list; track file.id) {
            <li>
              <span class="about">
                <span>{{ file.track ? file.track + '. ' : '' }}{{ file.title ?? 'Untitled' }}</span>
                <span class="path">{{ file.path }}</span>
                <span class="note">{{ quality[file.quality] }}, {{ size(file.size) }}{{ file.track ? '' : ', not on the track list' }}</span>
              </span>
              <input
                class="pick"
                type="checkbox"
                [attr.aria-label]="'Select ' + file.path"
                [checked]="picked().has(file.id)"
                [disabled]="work.busy()"
                (change)="toggle(file.id)"
              />
            </li>
          }
        </ul>
        @if (picked().size) {
          <p class="note" role="status">
            {{ picked().size === 1 ? 'The file moves' : 'The files move' }} to the recycle folder. If the album is monitored, Offbeat may
            download {{ picked().size === 1 ? 'its track' : 'their tracks' }} again.
          </p>
        }
      } @else if (!work.error()) {
        <p class="note" role="status">Looking at the files</p>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="closed.emit()">Close</button>
        @if (picked().size) {
          <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="remove()">
            {{ work.busy() ? 'Removing' : label() }}
          </button>
        }
      </div>
    </div>
  `,
})
export class FilesPanel implements OnInit {
  private readonly api = inject(Api);
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  readonly removed = output<void>();

  protected readonly work = worker();
  protected readonly quality = QUALITY_LABEL;
  protected readonly size = formatBytes;
  protected readonly files = signal<AlbumFile[] | null>(null);
  protected readonly picked = signal<ReadonlySet<number>>(new Set());
  protected readonly label = computed(() => `Remove ${count(this.picked().size, 'File')}`);
  protected readonly summary = computed(() => {
    const files = this.files() ?? [];
    return files.length ? `${count(files.length, 'file')}, ${formatBytes(files.reduce((sum, file) => sum + file.size, 0))}` : 'This album has no files.';
  });

  ngOnInit() {
    void this.work.run(() => this.load());
  }

  protected toggle(id: number) {
    this.picked.update((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected async remove() {
    const body: RemoveFilesRequest = { ids: [...this.picked()] };
    const done = await this.work.run(async () => {
      await this.api.post('manage/files/remove', body);
      this.picked.set(new Set());
      await this.load();
    });
    if (done) this.removed.emit();
  }

  private async load() {
    this.files.set(await this.api.get<AlbumFile[]>(`manage/albums/${this.mbid()}/files`));
  }
}
