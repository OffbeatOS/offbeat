import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import type { LibrarySettingsView } from '@offbeat/shared';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';
import { libraryPartStyles, librarySaver } from './library-parts';

const TOKENS = ['{artist}', '{album}', '{year}', '{disc}', '{track}', '{track:00}', '{title}', '{quality}'];

/** How imported files are named, with an example from the server, and where replaced files go. */
@Component({
  selector: 'ob-library-naming',
  imports: [ReactiveFormsModule, FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      .example {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 12px 14px;
        border-radius: var(--radius-input);
        background: var(--surface);
        border: 1px solid var(--border-sidebar);
      }
    `,
  ],
  template: `
    <div class="head">
      <h3>File names</h3>
      <p>Used when Offbeat imports a download. Files that are already in your music folders keep their names.</p>
    </div>
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      <ob-field label="Name files as" [hint]="'Use / between folders. Available: ' + tokens">
        <input class="input mono" formControlName="naming" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </ob-field>
      <div class="example" role="status">
        <span class="note">{{ edited() ? 'Example with the saved names. Save to see yours' : 'Example' }}</span>
        <span class="mono">{{ view().namingExample }}</span>
      </div>
      <ob-field
        label="Recycle folder"
        hint="Files an upgrade replaces are moved here, never deleted. Leave empty for a .offbeat-recycle folder inside the music folder they were in."
      >
        <input class="input mono" formControlName="recycleFolder" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder=".offbeat-recycle" />
      </ob-field>
      @if (saver.error()) {
        <p class="error" role="alert">{{ saver.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="submit" [disabled]="saver.busy() || form.invalid">
          {{ saver.busy() ? 'Saving' : 'Save' }}
        </button>
        @if (saver.saved()) {
          <span class="saved" role="status"><ob-icon name="check" [size]="14" [strokeWidth]="2.6" />Saved</span>
        }
      </div>
    </form>
  `,
})
export class LibraryNaming implements OnInit {
  readonly view = input.required<LibrarySettingsView>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly tokens = TOKENS.join(' ');
  /** The template differs from the saved one, which the example describes. */
  protected readonly edited = signal(false);
  protected readonly saver = librarySaver((view) => {
    this.changed.emit(view);
    this.fill(view);
  });
  protected readonly form = inject(FormBuilder).nonNullable.group({
    naming: ['', Validators.required],
    recycleFolder: [''],
  });

  constructor() {
    this.form.valueChanges.pipe(takeUntilDestroyed()).subscribe(({ naming }) => {
      this.saver.touched();
      this.edited.set(naming?.trim() !== this.view().options.naming);
    });
  }

  ngOnInit() {
    this.fill(this.view());
  }

  protected save() {
    const { naming, recycleFolder } = this.form.getRawValue();
    return this.saver.put({ options: { naming: naming.trim(), recycleFolder: recycleFolder.trim() || null } });
  }

  private fill({ options }: LibrarySettingsView) {
    this.form.reset({ naming: options.naming, recycleFolder: options.recycleFolder ?? '' }, { emitEvent: false });
    this.edited.set(false);
  }
}
