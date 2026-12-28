import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import type { LibraryOptions, LibrarySettingsView, MonitorChoice } from '@offbeat/shared';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';
import { Toggle } from '../../shared/toggle/toggle';
import { libraryPartStyles, librarySaver } from './library-parts';

const CHOICES: { value: MonitorChoice; label: string }[] = [
  { value: 'all', label: 'All albums and future releases' },
  { value: 'latest', label: 'Latest album and future releases' },
  { value: 'future', label: 'Only future releases' },
];

/** What happens when someone adds music, and what Offbeat searches for by itself. */
@Component({
  selector: 'ob-library-adding',
  imports: [ReactiveFormsModule, FormField, Icon, Toggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [libraryPartStyles],
  template: `
    <div class="head">
      <h3>Adding and searching</h3>
      <p>Monitored albums are the ones Offbeat gets for you. Searching needs an indexer or Prowlarr, and downloading needs a download client.</p>
    </div>
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      <ob-toggle
        formControlName="monitorArtists"
        label="Monitor new artists"
        hint="Adding a whole artist monitors the albums chosen below. Adding one album always monitors just that album."
      />
      @if (form.controls.monitorArtists.value) {
        <ob-field label="Albums to monitor" hint="Which albums to get when you add a whole artist. You can add more from the artist's page.">
          <span class="select">
            <select class="input" formControlName="monitorAlbums">
              @for (choice of choices; track choice.value) {
                <option [ngValue]="choice.value">{{ choice.label }}</option>
              }
            </select>
          </span>
        </ob-field>
      }
      <ob-toggle
        formControlName="searchOnAdd"
        label="Search when adding"
        hint="Look for what was just added right away, and download the best release."
      />
      <ob-toggle
        formControlName="searchAutomatically"
        label="Search automatically"
        hint="Keep looking for monitored albums that are missing, and for new releases as they come out."
      />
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
export class LibraryAdding implements OnInit {
  readonly options = input.required<LibraryOptions>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly choices = CHOICES;
  protected readonly saver = librarySaver((view) => this.changed.emit(view));
  protected readonly form = inject(FormBuilder).nonNullable.group({
    monitorArtists: [true],
    monitorAlbums: ['all' as MonitorChoice],
    searchOnAdd: [true],
    searchAutomatically: [true],
  });

  constructor() {
    this.form.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => this.saver.touched());
  }

  ngOnInit() {
    const { monitorArtists, monitorAlbums, searchOnAdd, searchAutomatically } = this.options();
    this.form.setValue({ monitorArtists, monitorAlbums, searchOnAdd, searchAutomatically });
  }

  protected save() {
    return this.saver.put({ options: this.form.getRawValue() });
  }
}
