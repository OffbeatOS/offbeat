import { ChangeDetectionStrategy, Component, output, signal } from '@angular/core';
import type { LibrarySettingsView, RootFolderView } from '@offbeat/shared';
import { Icon } from '../../shared/icon/icon';
import { FolderForm } from '../library/folder-form';
import { stepStyles } from './step-styles';

/** Step 2: where the music is. The scan runs in the background while setup goes on. */
@Component({
  selector: 'ob-music-step',
  imports: [FolderForm, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    stepStyles,
    `
      .problem {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        font-size: 14px;
        line-height: 1.5;
        color: var(--status-failed);
      }

      .problem ob-icon {
        margin-top: 3px;
      }

      .path {
        overflow-wrap: anywhere;
      }
    `,
  ],
  template: `
    <div class="intro">
      <h1>Your music</h1>
      <p>
        Choose the folder your music is in, or an empty one to start from nothing. Offbeat reads what is there, and puts
        new downloads there too, so it needs to be able to write to it. It does not rename or move the files you already
        have.
      </p>
      <p>
        Scanning starts right away and runs in the background. A large library can take hours the first time, because
        MusicBrainz, where the details come from, answers one request a second. You can keep going in the meantime.
      </p>
    </div>
    @if (troubled(); as folder) {
      <p class="problem" role="alert">
        <ob-icon name="alert" [size]="16" [strokeWidth]="2" />
        <span class="path">{{ folder.path }} was added, but there is a problem: {{ folder.problem }}</span>
      </p>
      <div class="actions">
        <span></span>
        <button class="btn btn-primary" type="button" (click)="done.emit()">Continue and fix it later</button>
      </div>
    } @else {
      <ob-folder-form submitLabel="Continue" (added)="added($event)" />
    }
  `,
})
export class MusicStep {
  readonly done = output();
  /** Saved, but Offbeat cannot fully use it. */
  protected readonly troubled = signal<RootFolderView | null>(null);

  protected added(view: LibrarySettingsView) {
    const folder = view.rootFolders.find((f) => f.problem);
    if (folder) this.troubled.set(folder);
    else this.done.emit();
  }
}
