import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import type { AddRootFolderRequest, LibrarySettingsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { LibraryScan } from '../../core/library-scan';
import { Session } from '../../core/session';
import { FormField } from '../../shared/form-field/form-field';

/**
 * Adds a music folder. The server checks that it exists and can be read and
 * written before saving it, and says what is wrong in plain words; then it
 * scans the folder in the background. Used by the setup wizard and by Settings.
 */
@Component({
  selector: 'ob-folder-form',
  imports: [ReactiveFormsModule, FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    form {
      display: flex;
      flex-direction: column;
      gap: 20px;
      max-width: 560px;
    }
  `,
  template: `
    <form [formGroup]="form" (ngSubmit)="add()" novalidate>
      <ob-field
        label="Folder path"
        hint="The path as Offbeat sees it. In Docker, that is the path inside the container, for example /music"
        [error]="error()"
      >
        <input
          class="input"
          formControlName="path"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          placeholder="/music"
          [attr.aria-invalid]="!!error()"
        />
      </ob-field>
      <div>
        <button class="btn" [class]="quiet() ? 'btn-outline' : 'btn-primary'" type="submit" [disabled]="busy()">
          {{ busy() ? 'Checking folder' : submitLabel() }}
        </button>
      </div>
    </form>
  `,
})
export class FolderForm {
  private readonly api = inject(Api);
  private readonly scan = inject(LibraryScan);
  private readonly session = inject(Session);

  readonly submitLabel = input('Add Folder');
  readonly quiet = input(false);
  readonly added = output<LibrarySettingsView>();

  protected readonly form = inject(FormBuilder).nonNullable.group({ path: [''] });
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected async add() {
    if (this.busy()) return;
    const body: AddRootFolderRequest = { path: this.form.controls.path.value.trim() };
    if (!body.path) {
      this.error.set('Enter the folder your music is in');
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const view = await this.api.post<LibrarySettingsView>('settings/library/folders', body);
      this.form.reset();
      this.session.libraryConfigured.set(true);
      this.scan.began();
      this.added.emit(view);
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}
