import { ChangeDetectionStrategy, Component, type OnInit, input, output, signal } from '@angular/core';
import type { LibraryOptions, LibrarySettingsView, ReleaseQuality } from '@offbeat/shared';
import { Icon } from '../../shared/icon/icon';
import { libraryPartStyles, librarySaver } from './library-parts';
import { QualityOrder } from './quality-order';
import { QualityProfiles } from './quality-profiles';

/** Which qualities are good enough, best first, when to stop looking for something better, and profiles for artists that differ. */
@Component({
  selector: 'ob-library-quality',
  imports: [Icon, QualityOrder, QualityProfiles],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [libraryPartStyles],
  template: `
    <div class="head">
      <h3>Quality</h3>
      <p>
        The qualities Offbeat may download by itself, best first. You can still pick any release yourself with Find Releases on
        an album's page.
      </p>
    </div>
    <form (submit)="$event.preventDefault(); save()" novalidate>
      <ob-quality-order [(accepted)]="accepted" [(upgradeUntil)]="upgradeUntil" (edited)="edited($event)" />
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
    <ob-quality-profiles [defaults]="options()" />
  `,
})
export class LibraryQuality implements OnInit {
  readonly options = input.required<LibraryOptions>();
  readonly changed = output<LibrarySettingsView>();

  protected readonly saver = librarySaver((view) => this.changed.emit(view));
  protected readonly accepted = signal<ReleaseQuality[]>([]);
  protected readonly upgradeUntil = signal<ReleaseQuality | null>(null);

  ngOnInit() {
    this.accepted.set([...this.options().qualities]);
    this.upgradeUntil.set(this.options().upgradeUntil);
  }

  protected edited(problem: string) {
    this.saver.touched();
    this.saver.error.set(problem);
  }

  protected save() {
    return this.saver.put({ options: { qualities: this.accepted(), upgradeUntil: this.upgradeUntil() } });
  }
}
