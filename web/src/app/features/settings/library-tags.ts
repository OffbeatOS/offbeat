import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import type { LibraryOptions, LibrarySettingsView } from '@offbeat/shared';
import { Icon } from '../../shared/icon/icon';
import { Toggle } from '../../shared/toggle/toggle';
import { libraryPartStyles, librarySaver } from './library-parts';

/** Whether imported files get tags from the library. Off until someone turns it on. */
@Component({
  selector: 'ob-library-tags',
  imports: [ReactiveFormsModule, Icon, Toggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [libraryPartStyles],
  template: `
    <div class="head">
      <h3>Tags</h3>
      <p>For FLAC and MP3 files that Offbeat imports from now on. To write tags to files you already have, use Write Tags on the page of an album or artist.</p>
    </div>
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      <ob-toggle
        formControlName="writeTags"
        label="Write tags when importing"
        hint="Puts titles, artists, album, numbers, date, and MusicBrainz ids into the copy in your music folder. Other tags stay, and the sound and the download are not touched."
      />
      <p class="note">
        Music from torrents takes up its space twice with this on. Without it, the library and the torrent client can use the same file on disk. With tags of its own, the library's file is a separate one.
      </p>
      @if (form.controls.writeTags.value) {
        <ob-toggle formControlName="writeCovers" label="Add covers" hint="Also puts the album cover into files that have no picture." />
      }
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
export class LibraryTags implements OnInit {
  readonly options = input.required<LibraryOptions>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly saver = librarySaver((view) => this.changed.emit(view));
  protected readonly form = inject(FormBuilder).nonNullable.group({ writeTags: [false], writeCovers: [true] });

  constructor() {
    this.form.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => this.saver.touched());
  }

  ngOnInit() {
    const { writeTags, writeCovers } = this.options();
    this.form.setValue({ writeTags, writeCovers });
  }

  protected save() {
    return this.saver.put({ options: this.form.getRawValue() });
  }
}
