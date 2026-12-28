import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import type { LibrarySettingsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { RecyclePanel } from '../manage/recycle-panel';
import { LibraryAdding } from './library-adding';
import { LibraryFolders } from './library-folders';
import { LibraryNaming } from './library-naming';
import { LibraryQuality } from './library-quality';
import { LibraryScanPanel } from './library-scan-panel';
import { LibraryTags } from './library-tags';
import { SettingsSection } from './settings-section';

/**
 * Settings, Library (admins): the music folders, scanning, and how music is
 * added, chosen, and named. Each part saves by itself, so saving one
 * leaves edits in the others alone.
 */
@Component({
  selector: 'ob-library-settings',
  imports: [LibraryAdding, LibraryFolders, LibraryNaming, LibraryQuality, LibraryScanPanel, LibraryTags, RecyclePanel, SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .part {
      padding-top: 32px;
      border-top: 1px solid var(--divider);
    }

    .error {
      font-size: 13px;
      color: var(--status-failed);
    }
  `,
  template: `
    <ob-settings-section heading="Library" description="Where your music lives, and how Offbeat adds to it.">
      @if (view(); as v) {
        <ob-library-folders [folders]="v.rootFolders" (changed)="view.set($event)" />
        <ob-library-scan-panel class="part" />
        <ob-library-adding class="part" [options]="v.options" (changed)="view.set($event)" />
        <ob-library-quality class="part" [options]="v.options" (changed)="view.set($event)" />
        <ob-library-naming class="part" [view]="v" (changed)="view.set($event)" />
        <ob-library-tags class="part" [options]="v.options" (changed)="view.set($event)" />
        <ob-recycle-panel class="part" />
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class LibrarySettings implements OnInit {
  private readonly api = inject(Api);
  protected readonly view = signal<LibrarySettingsView | null>(null);
  protected readonly error = signal('');

  async ngOnInit() {
    try {
      this.view.set(await this.api.get<LibrarySettingsView>('settings/library'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load the library settings');
    }
  }
}
