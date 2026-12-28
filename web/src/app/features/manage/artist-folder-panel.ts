import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output, signal } from '@angular/core';
import type { ArtistFolderView } from '@offbeat/shared';
import { Api } from '../../core/api';
import { count, manageStyles, worker } from './manage-parts';

/** Which music folder new albums of an artist go to. */
@Component({
  selector: 'ob-artist-folder-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: manageStyles,
  template: `
    <div class="panel" role="group" aria-label="Music folder">
      <h3>Music Folder</h3>
      <p class="note">New albums go to the folder you choose. Files that are there already stay where they are.</p>
      @if (view(); as v) {
        @for (folder of v.folders; track folder.id) {
          <label class="choice">
            <input type="radio" name="artist-folder" [checked]="v.current === folder.id" [disabled]="work.busy()" (change)="use(folder.id)" />
            <span>
              <span class="path">{{ folder.path }}</span>
              <span class="note">{{ files(folder.files) }} of this artist</span>
            </span>
          </label>
        }
        @if (v.current === null) {
          <p class="note">Nothing is chosen yet. Offbeat uses the folder with most of this artist's files, or the one with the most room.</p>
        }
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-outline btn-sm" type="button" (click)="closed.emit()">Close</button>
      </div>
    </div>
  `,
})
export class ArtistFolderPanel implements OnInit {
  private readonly api = inject(Api);
  readonly mbid = input.required<string>();
  readonly closed = output<void>();

  protected readonly work = worker();
  protected readonly view = signal<ArtistFolderView | null>(null);
  protected readonly files = (n: number) => count(n, 'file');

  ngOnInit() {
    void this.work.run(async () => this.view.set(await this.api.get<ArtistFolderView>(this.url())));
  }

  protected async use(rootFolderId: number) {
    const before = this.view();
    const done = await this.work.run(async () => this.view.set(await this.api.put<ArtistFolderView>(this.url(), { rootFolderId })));
    // The browser has moved the mark already. A new object puts it back where it was.
    if (!done && before) this.view.set({ ...before, folders: before.folders.map((folder) => ({ ...folder })) });
  }

  private url() {
    return `manage/artists/${this.mbid()}/folder`;
  }
}
