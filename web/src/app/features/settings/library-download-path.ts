import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import type { LibrarySettingsView } from '@offbeat/shared';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';
import { libraryPartStyles, librarySaver } from './library-parts';

/** Where Offbeat finds what SABnzbd finished, when the two see that folder at different paths. */
@Component({
  selector: 'ob-library-download-path',
  imports: [ReactiveFormsModule, FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [libraryPartStyles],
  template: `
    <div class="head">
      <h3>Finished downloads</h3>
      <p>
        SABnzbd tells Offbeat where it put a finished download, and Offbeat moves the files into your music folder. In Docker the
        same folder can have a different path in each container. If it does, enter both here. If both see it at the same path,
        leave these empty.
      </p>
    </div>
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      <ob-field label="Path in SABnzbd" hint="For example /config/Downloads/complete">
        <input class="input mono" formControlName="remote" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </ob-field>
      <ob-field label="The same folder in Offbeat" hint="For example /downloads">
        <input class="input mono" formControlName="local" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </ob-field>
      @if (saver.error()) {
        <p class="error" role="alert">{{ saver.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="submit" [disabled]="saver.busy()">{{ saver.busy() ? 'Saving' : 'Save' }}</button>
        @if (saver.saved()) {
          <span class="saved" role="status"><ob-icon name="check" [size]="14" [strokeWidth]="2.6" />Saved</span>
        }
      </div>
    </form>
  `,
})
export class LibraryDownloadPath implements OnInit {
  readonly path = input.required<LibrarySettingsView['downloadPath']>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly saver = librarySaver((view) => this.changed.emit(view));
  protected readonly form = inject(FormBuilder).nonNullable.group({ remote: [''], local: [''] });

  constructor() {
    this.form.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => this.saver.touched());
  }

  ngOnInit() {
    this.form.setValue(this.path() ?? { remote: '', local: '' });
  }

  protected save() {
    const value = this.form.getRawValue();
    const remote = value.remote.trim();
    const local = value.local.trim();
    if (!remote !== !local) {
      this.saver.error.set('Enter both paths, or leave both empty.');
      return;
    }
    return this.saver.put({ downloadPath: remote ? { remote, local } : null });
  }
}
