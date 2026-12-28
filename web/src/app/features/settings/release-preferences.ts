import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import type { ReleaseProtocol, ReleaseRulesRequest, ReleaseRulesView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';
import { libraryPartStyles } from './library-parts';

/** Usenet or torrents first, how long the other waits, and how many seeders a torrent needs. */
@Component({
  selector: 'ob-release-preferences',
  imports: [FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      .pair {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
        gap: 20px;
      }
    `,
  ],
  template: `
    <div class="head">
      <h3>Usenet and torrents</h3>
      <p>{{ about() }}</p>
    </div>
    <form (submit)="$event.preventDefault(); save()" novalidate>
      <ob-field label="Take first" hint="Among releases of the same quality and score">
        <span class="select">
          <select class="input" [value]="preferred()" (change)="edit(preferred, $any($event.target).value)">
            <option value="usenet" [selected]="preferred() === 'usenet'">Usenet</option>
            <option value="torrent" [selected]="preferred() === 'torrent'">Torrents</option>
          </select>
        </span>
      </ob-field>
      <div class="pair">
        <ob-field [label]="'Hours ' + other() + ' wait'" [hint]="'How long new ' + other() + ' wait for one of the kind you take first. 0 to 168'">
          <input class="input" type="number" min="0" max="168" step="1" [value]="delayHours()" (input)="edit(delayHours, $any($event.target).value)" />
        </ob-field>
        <ob-field label="Fewest seeders" hint="Torrents that fewer people share are not picked. At least 1">
          <input class="input" type="number" min="1" max="1000" step="1" [value]="minSeeders()" (input)="edit(minSeeders, $any($event.target).value)" />
        </ob-field>
      </div>
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="submit" [disabled]="busy()">{{ busy() ? 'Saving' : 'Save' }}</button>
        @if (saved()) {
          <span class="saved" role="status"><ob-icon name="check" [size]="14" [strokeWidth]="2.6" />Saved</span>
        }
      </div>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </form>
  `,
})
export class ReleasePreferences {
  private readonly api = inject(Api);
  readonly view = input.required<ReleaseRulesView>();
  readonly changed = output<ReleaseRulesView>();

  // Each on its own, so that saving a rule below does not undo what is being typed here.
  private readonly was = {
    preferred: computed(() => this.view().preferred),
    delayHours: computed(() => String(this.view().delayHours)),
    minSeeders: computed(() => String(this.view().minSeeders)),
  };
  protected readonly preferred = linkedSignal<ReleaseProtocol>(() => this.was.preferred());
  /** As typed, so an empty box is told apart from 0. */
  protected readonly delayHours = linkedSignal(() => this.was.delayHours());
  protected readonly minSeeders = linkedSignal(() => this.was.minSeeders());
  protected readonly busy = signal(false);
  protected readonly saved = signal(false);
  protected readonly error = signal('');

  protected readonly other = computed(() => (this.preferred() === 'usenet' ? 'torrents' : 'Usenet releases'));
  protected readonly about = computed(() => {
    const { downloadable } = this.view();
    if (downloadable.length > 1) return 'You have a download client for both. Say which goes first when both have an album.';
    if (!downloadable.length) return 'Which goes first once you have a download client for both.';
    return `You only have a download client for ${downloadable[0] === 'usenet' ? 'Usenet, so torrents are not picked' : 'torrents, so Usenet releases are not picked'}.`;
  });

  protected edit<T>(field: { set: (value: T) => void }, value: T) {
    field.set(value);
    this.saved.set(false);
    this.error.set('');
  }

  protected async save() {
    if (this.busy()) return;
    const whole = (text: string, min: number, max: number) => (/^\d+$/.test(text.trim()) && Number(text) >= min && Number(text) <= max ? Number(text) : null);
    const delayHours = whole(this.delayHours(), 0, 168);
    const minSeeders = whole(this.minSeeders(), 1, 1000);
    this.saved.set(false);
    if (delayHours === null) return this.error.set('Enter the hours as a whole number from 0 to 168.');
    if (minSeeders === null) return this.error.set('Enter the seeders as a whole number from 1 to 1000.');
    this.busy.set(true);
    this.error.set('');
    try {
      const body: ReleaseRulesRequest = { preferred: this.preferred(), delayHours, minSeeders };
      this.changed.emit(await this.api.put<ReleaseRulesView>('settings/release-rules', body));
      this.saved.set(true);
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}
