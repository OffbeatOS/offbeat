import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { RemovalPreview, RemoveRequest } from '@offbeat/shared';
import { Api } from '../../core/api';
import { formatBytes } from '../../shared/format';
import { count, manageStyles, worker } from './manage-parts';

/** Says what removing an artist or album does, asks about its files, and does it. */
@Component({
  selector: 'ob-remove-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: manageStyles,
  template: `
    <div class="panel" role="group" [attr.aria-label]="heading()">
      <h3>{{ heading() }}</h3>
      @if (preview(); as p) {
        <p class="note">
          @if (kind() === 'artists') {
            The artist and all their albums leave the library. Offbeat stops looking for their music.
          } @else {
            Offbeat stops looking for this album. It stays listed on the artist's page, where you can add it again.
          }
          @if (p.downloads) {
            {{ p.downloads === 1 ? 'Its download is' : 'Its ' + p.downloads + ' downloads are' }} stopped.
          }
        </p>
        @if (p.files) {
          <label class="choice">
            <input type="checkbox" [checked]="withFiles()" [disabled]="work.busy()" (change)="withFiles.set(!withFiles())" />
            <span>
              Also remove {{ files() }} ({{ size() }})
              <span class="note">
                @if (withFiles()) {
                  They move to the recycle folder, and nothing is deleted. <span class="path">{{ p.recycleFolders.join(', ') }}</span>
                } @else {
                  The files stay where they are. Offbeat does not add them back by itself.
                }
              </span>
            </span>
          </label>
        }
        <div class="actions">
          <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="closed.emit()">Cancel</button>
          <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="remove()">
            {{ work.busy() ? 'Removing' : withFiles() && p.files ? 'Remove with Files' : 'Remove' }}
          </button>
        </div>
      } @else if (!work.error()) {
        <p class="note" role="status">Looking at what it has</p>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
    </div>
  `,
})
export class RemovePanel implements OnInit {
  private readonly api = inject(Api);
  readonly kind = input.required<'artists' | 'albums'>();
  readonly mbid = input.required<string>();
  readonly closed = output<void>();
  readonly removed = output<void>();

  protected readonly work = worker();
  protected readonly preview = signal<RemovalPreview | null>(null);
  /** Off at first: keeping files is the choice that is easy to change later. */
  protected readonly withFiles = signal(false);
  protected readonly heading = computed(() => `Remove ${this.preview()?.title ?? (this.kind() === 'artists' ? 'Artist' : 'Album')}`);
  protected readonly files = computed(() => count(this.preview()?.files ?? 0, 'file'));
  protected readonly size = computed(() => formatBytes(this.preview()?.bytes ?? 0));

  ngOnInit() {
    void this.work.run(async () => this.preview.set(await this.api.get<RemovalPreview>(`manage/${this.kind()}/${this.mbid()}/removal`)));
  }

  protected async remove() {
    const body: RemoveRequest = { withFiles: this.withFiles() };
    if (await this.work.run(() => this.api.post(`manage/${this.kind()}/${this.mbid()}/remove`, body))) this.removed.emit();
  }
}
