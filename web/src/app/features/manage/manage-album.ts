import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { Session } from '../../core/session';
import { EditionPanel } from './edition-panel';
import { FilesPanel } from './files-panel';
import { manageStyles } from './manage-parts';
import { RemovePanel } from './remove-panel';
import { RenamePanel } from './rename-panel';
import { TagsPanel } from './tags-panel';

type Panel = 'files' | 'rename' | 'tags' | 'edition' | 'remove';

/** On the album page: its files, their names and tags, the edition, and removing it. Shows only what this person may do. */
@Component({
  selector: 'ob-manage-album',
  imports: [EditionPanel, FilesPanel, RemovePanel, RenamePanel, TagsPanel],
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
        @case ('files') {
          <ob-files-panel [mbid]="mbid()" (closed)="open.set(null)" (removed)="changed.emit()" />
        }
        @case ('rename') {
          <ob-rename-panel kind="albums" [mbid]="mbid()" (closed)="open.set(null)" (renamed)="changed.emit()" />
        }
        @case ('tags') {
          <ob-tags-panel kind="albums" [mbid]="mbid()" (closed)="open.set(null)" (written)="changed.emit()" />
        }
        @case ('edition') {
          <ob-edition-panel [mbid]="mbid()" (closed)="open.set(null)" (changed)="changed.emit()" />
        }
        @case ('remove') {
          <ob-remove-panel kind="albums" [mbid]="mbid()" (closed)="open.set(null)" (removed)="open.set(null); changed.emit()" />
        }
      }
    }
  `,
})
export class ManageAlbum {
  private readonly session = inject(Session);
  readonly mbid = input.required<string>();
  /** The album is not what it was: load it again. */
  readonly changed = output<void>();

  /** Closes when the page goes on to another album. */
  protected readonly open = linkedSignal<string, Panel | null>({ source: this.mbid, computation: () => null });
  protected readonly panels = computed<{ id: Panel; label: string }[]>(() => {
    const admin = this.session.user()?.role === 'admin';
    const mayDelete = this.session.can('delete');
    return [
      ...(mayDelete ? [{ id: 'files' as const, label: 'Files' }] : []),
      ...(admin ? [{ id: 'rename' as const, label: 'Rename Files' }, { id: 'tags' as const, label: 'Write Tags' }, { id: 'edition' as const, label: 'Edition' }] : []),
      ...(mayDelete ? [{ id: 'remove' as const, label: 'Remove Album' }] : []),
    ];
  });
}
