import { ChangeDetectionStrategy, Component, type OnInit, inject, input, signal } from '@angular/core';
import type { LibraryOptions, QualityProfile, QualityProfileRequest, ReleaseQuality } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { FormField } from '../../shared/form-field/form-field';
import { libraryPartStyles } from './library-parts';
import { QualityOrder } from './quality-order';

/** Quality profiles: other qualities for some artists. Chosen on an artist's page, or for several artists in Library. */
@Component({
  selector: 'ob-quality-profiles',
  imports: [FormField, QualityOrder],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    libraryPartStyles,
    `
      :host {
        gap: 14px;
        padding-top: 8px;
      }

      h4 {
        margin: 0;
        font-size: 15px;
        font-weight: 600;
      }

      ul {
        list-style: none;
        margin: 0;
        padding: 0;
        max-width: 560px;
        border-top: 1px solid var(--divider);
      }

      li {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px 14px;
        padding: 12px 0;
        border-bottom: 1px solid var(--divider);
      }

      .what {
        flex: 1 1 220px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        font-size: 14px;
        font-weight: 500;
        overflow-wrap: anywhere;
      }

      .what .note {
        font-weight: 400;
      }

      form {
        padding: 8px 0;
      }

      .add {
        align-self: flex-start;
      }
    `,
  ],
  template: `
    <div class="head">
      <h4>Profiles</h4>
      <p>For artists you want in other qualities than the ones above. Choose a profile on an artist's page, or for several artists at once with Edit in Library.</p>
    </div>
    @if (profiles(); as list) {
      @if (list.length) {
        <ul>
          @for (profile of list; track profile.id) {
            <li>
              <span class="what">
                {{ profile.name }}
                <span class="note">{{ describe(profile) }}</span>
              </span>
              @if (removing() === profile.id) {
                <span class="note">{{ consequence(profile) }}</span>
                <button class="btn btn-primary btn-sm" type="button" [disabled]="busy()" (click)="remove(profile)">Delete Profile</button>
                <button class="btn btn-ghost btn-sm" type="button" (click)="removing.set(null)">Cancel</button>
              } @else if (editing() !== profile.id) {
                <button class="btn btn-outline btn-sm" type="button" [attr.aria-label]="'Edit ' + profile.name" (click)="edit(profile)">Edit</button>
                <button class="btn btn-ghost btn-sm" type="button" [attr.aria-label]="'Delete ' + profile.name" (click)="askToRemove(profile)">Delete</button>
              }
            </li>
          }
        </ul>
      }
      @if (editing() !== null) {
        <form (submit)="$event.preventDefault(); save()" novalidate>
          <ob-field label="Profile name">
            <input class="input" type="text" maxlength="60" [value]="name()" (input)="name.set($any($event.target).value)" />
          </ob-field>
          <ob-quality-order [(accepted)]="accepted" [(upgradeUntil)]="upgradeUntil" (edited)="error.set($event)" />
          <div class="actions">
            <button class="btn btn-primary btn-sm" type="submit" [disabled]="busy()">{{ busy() ? 'Saving' : 'Save Profile' }}</button>
            <button class="btn btn-ghost btn-sm" type="button" (click)="editing.set(null)">Cancel</button>
          </div>
        </form>
      } @else {
        <button class="btn btn-outline btn-sm add" type="button" (click)="edit(null)">Add Profile</button>
      }
    }
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
  `,
})
export class QualityProfiles implements OnInit {
  private readonly api = inject(Api);
  /** What a new profile starts from. */
  readonly defaults = input.required<LibraryOptions>();

  protected readonly profiles = signal<QualityProfile[] | null>(null);
  /** The profile being edited, or `new`. */
  protected readonly editing = signal<number | 'new' | null>(null);
  protected readonly removing = signal<number | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly name = signal('');
  protected readonly accepted = signal<ReleaseQuality[]>([]);
  protected readonly upgradeUntil = signal<ReleaseQuality | null>(null);

  ngOnInit() {
    return this.load();
  }

  protected describe({ qualities, upgradeUntil, artists }: QualityProfile): string {
    const names = qualities.map((quality) => QUALITY_LABEL[quality]).join(', ');
    const until = upgradeUntil ? `. Upgrades until ${QUALITY_LABEL[upgradeUntil]}` : '. Never replaces files';
    return `${names}${until}. ${artists === 1 ? '1 artist' : `${artists} artists`}`;
  }

  protected consequence({ artists }: QualityProfile): string {
    if (!artists) return 'No artist uses it.';
    return `${artists === 1 ? '1 artist goes' : `${artists} artists go`} back to the qualities above.`;
  }

  protected edit(profile: QualityProfile | null) {
    const from = profile ?? this.defaults();
    this.editing.set(profile?.id ?? 'new');
    this.removing.set(null);
    this.name.set(profile?.name ?? '');
    this.accepted.set([...from.qualities]);
    this.upgradeUntil.set(from.upgradeUntil);
    this.error.set('');
  }

  protected askToRemove(profile: QualityProfile) {
    this.editing.set(null);
    this.removing.set(profile.id);
    this.error.set('');
  }

  protected save() {
    const id = this.editing();
    const body: QualityProfileRequest = { name: this.name().trim(), qualities: this.accepted(), upgradeUntil: this.upgradeUntil() };
    if (!body.name) {
      this.error.set('Give the profile a name.');
      return;
    }
    return this.act(() => (id === 'new' ? this.api.post('profiles', body) : this.api.put(`profiles/${id}`, body)));
  }

  protected remove(profile: QualityProfile) {
    return this.act(() => this.api.delete(`profiles/${profile.id}`));
  }

  private async act(run: () => Promise<unknown>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await run();
      this.editing.set(null);
      this.removing.set(null);
      await this.load();
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }

  private async load() {
    try {
      this.profiles.set(await this.api.get<QualityProfile[]>('profiles'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load the quality profiles');
    }
  }
}
