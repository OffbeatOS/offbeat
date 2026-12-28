import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import type { LibrarySettingsView, RootFolderView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { Session } from '../../core/session';
import { formatBytes } from '../../shared/format';
import { Icon } from '../../shared/icon/icon';
import { FolderForm } from '../library/folder-form';
import { libraryPartStyles } from './library-parts';

/** The folders the library lives in: whether Offbeat can use each one, adding, and removing. */
@Component({
  selector: 'ob-library-folders',
  imports: [FolderForm, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      ul {
        list-style: none;
        margin: 0;
        padding: 0;
        border-top: 1px solid var(--divider);
      }

      li {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 12px 16px;
        padding: 14px 0;
        border-bottom: 1px solid var(--divider);
      }

      .about {
        flex: 1 1 240px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }

      .state {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        font-size: 13px;
        line-height: 1.45;
        color: var(--text-3);

        ob-icon {
          margin-top: 2px;
        }

        &.bad {
          color: var(--status-failed);
        }
      }

      .confirm {
        flex-basis: 100%;
        display: flex;
        flex-direction: column;
        gap: 12px;
        padding: 14px 16px;
        border-radius: var(--radius-input);
        background: var(--surface);
        border: 1px solid var(--border-sidebar);

        p {
          font-size: 13px;
          line-height: 1.5;
          color: var(--text-2);
        }
      }
    `,
  ],
  template: `
    <div class="head">
      <h3>Music folders</h3>
      <p>Offbeat scans these folders, plays from them, and puts new downloads in them.</p>
    </div>
    <ul>
      @for (folder of folders(); track folder.id) {
        <li>
          <div class="about">
            <span class="mono">{{ folder.path }}</span>
            @if (problem(folder); as message) {
              <span class="state bad"><ob-icon name="alert" [size]="14" [strokeWidth]="2" />{{ message }}</span>
            } @else {
              <span class="state"><ob-icon name="check" [size]="14" [strokeWidth]="2.6" />{{ fine(folder) }}</span>
            }
          </div>
          @if (confirming() === folder.id) {
            <div class="confirm" role="group" [attr.aria-label]="'Remove ' + folder.path">
              <p>
                Offbeat will forget this folder and the files in it. Nothing on disk is touched, and adding the folder again
                brings the files back.
                @if (folders().length === 1) {
                  This is your only music folder, so Offbeat will ask you for one before you can go on.
                }
              </p>
              <div class="actions">
                <button class="btn btn-outline btn-sm" type="button" [disabled]="busy()" (click)="remove(folder)">
                  {{ busy() ? 'Removing' : 'Remove Folder' }}
                </button>
                <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" (click)="confirming.set(null)">Keep</button>
              </div>
            </div>
          } @else {
            <button class="btn btn-ghost btn-sm" type="button" [attr.aria-label]="'Remove ' + folder.path" (click)="confirming.set(folder.id)">
              Remove
            </button>
          }
        </li>
      } @empty {
        <li><span class="note">No music folder yet. Add the one your music is in, or an empty one.</span></li>
      }
    </ul>
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
    <ob-folder-form [quiet]="true" (added)="changed.emit($event)" />
  `,
})
export class LibraryFolders {
  private readonly api = inject(Api);
  private readonly session = inject(Session);

  readonly folders = input.required<RootFolderView[]>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly confirming = signal<number | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected problem(folder: RootFolderView): string {
    if (folder.problem) return folder.problem;
    if (!folder.readable) return 'Offbeat cannot read this folder.';
    return folder.writable ? '' : 'Offbeat can read this folder but not write to it, so it cannot import downloads here.';
  }

  protected fine(folder: RootFolderView): string {
    return folder.freeBytes === null ? 'Ready' : `Ready, ${formatBytes(folder.freeBytes)} free`;
  }

  protected async remove(folder: RootFolderView) {
    this.busy.set(true);
    this.error.set('');
    try {
      const view = await this.api.delete<LibrarySettingsView>(`settings/library/folders/${folder.id}`);
      this.session.libraryConfigured.set(view.rootFolders.length > 0);
      this.confirming.set(null);
      this.changed.emit(view);
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}
