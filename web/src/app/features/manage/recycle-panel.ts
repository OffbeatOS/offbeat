import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, signal } from '@angular/core';
import type { EmptyRecycleRequest, RecycleView } from '@offbeat/shared';
import { Api } from '../../core/api';
import { formatBytes } from '../../shared/format';
import { count, manageStyles, worker } from './manage-parts';

/** Settings, Library: how much the recycle folder holds, and emptying it. */
@Component({
  selector: 'ob-recycle-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: manageStyles,
  template: `
    <h3>Recycle folder</h3>
    <p class="note">Files you remove, and files that better ones replace, are kept here. Offbeat never empties it by itself.</p>
    @if (view(); as v) {
      <ul class="rows">
        @for (folder of v.folders; track folder.path) {
          <li>
            <span class="path">{{ folder.path }}</span>
            <span class="note">{{ files(folder.files) }}{{ folder.files ? ', ' + size(folder.bytes) : '' }}</span>
          </li>
        }
      </ul>
      @if (confirming()) {
        <div class="panel" role="group" aria-label="Empty the recycle folder">
          <p>{{ warning() }}</p>
          <div class="actions">
            <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="confirming.set(false)">Keep Them</button>
            <button class="btn btn-primary btn-sm" type="button" [disabled]="work.busy()" (click)="empty()">{{ work.busy() ? 'Deleting' : 'Delete for Good' }}</button>
          </div>
        </div>
      } @else if (v.files) {
        <div class="actions">
          <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="ask()">Empty</button>
        </div>
      }
    }
    @if (work.error()) {
      <p class="error" role="alert">{{ work.error() }}</p>
    }
  `,
})
export class RecyclePanel implements OnInit {
  private readonly api = inject(Api);
  protected readonly work = worker();
  protected readonly view = signal<RecycleView | null>(null);
  protected readonly confirming = signal(false);
  protected readonly size = formatBytes;
  protected readonly files = (n: number) => (n ? count(n, 'file') : 'Empty');
  protected readonly warning = computed(() => {
    const view = this.view();
    return view ? `This deletes ${count(view.files, 'file')} (${formatBytes(view.bytes)}) for good. They cannot be brought back.` : '';
  });

  ngOnInit() {
    void this.work.run(() => this.load());
  }

  /** Counts again first, so the warning is about what is there now. */
  protected async ask() {
    if (await this.work.run(() => this.load())) this.confirming.set(!!this.view()?.files);
  }

  protected async empty() {
    const { files, bytes } = this.view()!;
    const body: EmptyRecycleRequest = { files, bytes };
    const done = await this.work.run(async () => this.view.set(await this.api.post<RecycleView>('manage/recycle/empty', body)));
    this.confirming.set(false);
    if (done) return;
    // Some may be gone, or there may be more: show what is true.
    const { error } = this.work;
    const why = error();
    await this.work.run(() => this.load());
    error.set(why);
  }

  private async load() {
    this.view.set(await this.api.get<RecycleView>('manage/recycle'));
  }
}
