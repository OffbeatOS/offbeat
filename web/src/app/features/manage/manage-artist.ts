import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal } from '@angular/core';
import { Router } from '@angular/router';
import { Session } from '../../core/session';
import { ArtistFolderPanel } from './artist-folder-panel';
import { manageStyles } from './manage-parts';
import { RemovePanel } from './remove-panel';
import { RenamePanel } from './rename-panel';
import { TagsPanel } from './tags-panel';

type Panel = 'rename' | 'tags' | 'folder' | 'remove';

/** On the artist page: names and tags of all their files, which music folder they are in, and removing them. Shows only what this person may do. */
@Component({
  selector: 'ob-manage-artist',
  imports: [ArtistFolderPanel, RemovePanel, RenamePanel, TagsPanel],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: manageStyles,
  template: `
    @if (panels().length) {
      <h2>Manage</h2>
      <div class="actions">
        @for (item of panels(); track item.id) {
          <button class="btn btn-outline btn-sm" type="button" [attr.aria-expanded]="open() === item.id" (click)="open.set(open() === item.id ? null : item.id)">{{ item.label }}</button>
        }
      </div>
      @switch (open()) {
        @case ('rename') {
          <ob-rename-panel kind="artists" [mbid]="mbid()" (closed)="open.set(null)" />
        }
        @case ('tags') {
          <ob-tags-panel kind="artists" [mbid]="mbid()" (closed)="open.set(null)" />
        }
        @case ('folder') {
          <ob-artist-folder-panel [mbid]="mbid()" (closed)="open.set(null)" />
        }
        @case ('remove') {
          <ob-remove-panel kind="artists" [mbid]="mbid()" (closed)="open.set(null)" (removed)="leave()" />
        }
      }
    }
  `,
})
export class ManageArtist {
  private readonly session = inject(Session);
  private readonly router = inject(Router);
  readonly mbid = input.required<string>();

  /** Closes when the page goes on to another artist. */
  protected readonly open = linkedSignal<string, Panel | null>({ source: this.mbid, computation: () => null });
  protected readonly panels = computed<{ id: Panel; label: string }[]>(() => [
    ...(this.session.user()?.role === 'admin' ? [{ id: 'rename' as const, label: 'Rename Files' }, { id: 'tags' as const, label: 'Write Tags' }, { id: 'folder' as const, label: 'Music Folder' }] : []),
    ...(this.session.can('delete') ? [{ id: 'remove' as const, label: 'Remove Artist' }] : []),
  ]);

  /** There is nothing left to manage here. */
  protected leave() {
    void this.router.navigate(['/library']);
  }
}
