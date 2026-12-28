import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { QualityProfile, UpdateArtistsRequest, UpdatedArtists } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';

type Monitor = NonNullable<UpdateArtistsRequest['monitor']>;

const MONITOR: { value: Monitor; label: string }[] = [
  { value: 'all', label: 'All albums' },
  { value: 'latest', label: 'The latest album' },
  { value: 'future', label: 'Only new releases' },
  { value: 'none', label: 'Nothing' },
];
const CONSEQUENCE: Record<Monitor, string> = {
  all: 'Offbeat looks for every album of theirs that is missing, a few each hour.',
  latest: 'Their latest album is monitored too, and what they release from now on. Albums monitored already stay so.',
  future: 'What they release from now on is monitored. Albums monitored already stay so.',
  none: 'Offbeat stops looking for anything of theirs. Files you have stay.',
};

/** The bar of the Library while several artists are being edited: what to change, and applying it. */
@Component({
  selector: 'ob-library-edit-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      position: sticky;
      top: 8px;
      z-index: 5;
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 14px 16px;
      border: 1px solid var(--border-button);
      border-radius: var(--radius-card);
      background: var(--surface-2);
    }

    .row {
      display: flex;
      align-items: flex-end;
      flex-wrap: wrap;
      gap: 12px;
    }

    .count {
      flex-grow: 1;
      align-self: center;
      font-size: 14px;
      font-weight: 600;
    }

    .choice {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
      color: var(--text-3);
    }

    .choice .select {
      width: 190px;
    }

    .actions {
      display: flex;
      gap: 8px;
      align-items: center;
      min-height: 44px;
    }

    p {
      font-size: 13px;
      line-height: 1.45;
      color: var(--text-2);
    }

    .error {
      color: var(--status-failed);
    }

    @media (max-width: 767px) {
      .count {
        flex-basis: 100%;
      }

      .choice {
        flex: 1 1 130px;
        min-width: 0;
      }

      .choice .select {
        width: 100%;
      }

      .btn-sm {
        height: var(--touch-target);
      }
    }
  `,
  template: `
    <div class="row">
      <span class="count" role="status">{{ mbids().length === 1 ? '1 artist selected' : mbids().length + ' artists selected' }}</span>
      <div class="actions">
        <button class="btn btn-ghost btn-sm" type="button" (click)="selectAll.emit()">Select All</button>
        <button class="btn btn-ghost btn-sm" type="button" [disabled]="!mbids().length" (click)="selectNone.emit()">Select None</button>
      </div>
    </div>
    <div class="row">
      <label class="choice">
        Monitor
        <span class="select">
          <select class="input" (change)="monitor.set($any($event.target).value)">
            <option value="" [selected]="!monitor()">No change</option>
            @for (choice of choices; track choice.value) {
              <option [value]="choice.value" [selected]="monitor() === choice.value">{{ choice.label }}</option>
            }
          </select>
        </span>
      </label>
      @if (profiles().length) {
        <label class="choice">
          Quality
          <span class="select">
            <select class="input" (change)="profile.set($any($event.target).value)">
              <option value="" [selected]="!profile()">No change</option>
              <option value="default" [selected]="profile() === 'default'">Usual qualities</option>
              @for (p of profiles(); track p.id) {
                <option [value]="p.id" [selected]="profile() === '' + p.id">{{ p.name }}</option>
              }
            </select>
          </span>
        </label>
      }
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="button" [disabled]="busy() || !mbids().length || !(monitor() || profile())" (click)="apply()">
          {{ busy() ? 'Applying' : 'Apply' }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" (click)="done.emit()">Done</button>
      </div>
    </div>
    @if (consequence()) {
      <p>{{ consequence() }}</p>
    }
    @if (message()) {
      <p role="status">{{ message() }}</p>
    }
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
  `,
})
export class LibraryEditBar implements OnInit {
  private readonly api = inject(Api);

  /** The artists selected. */
  readonly mbids = input.required<string[]>();
  readonly selectAll = output();
  readonly selectNone = output();
  /** They were changed, so the list should be read again. */
  readonly changed = output();
  readonly done = output();

  protected readonly choices = MONITOR;
  protected readonly profiles = signal<QualityProfile[]>([]);
  protected readonly monitor = signal<Monitor | ''>('');
  /** A profile's id, `default` for the qualities in Settings, or empty to leave it. */
  protected readonly profile = signal('');
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly error = signal('');
  protected readonly consequence = computed(() => {
    const monitor = this.monitor();
    return monitor ? CONSEQUENCE[monitor] : '';
  });

  async ngOnInit() {
    try {
      this.profiles.set(await this.api.get<QualityProfile[]>('profiles'));
    } catch {
      // monitoring can still be changed
    }
  }

  protected async apply() {
    const monitor = this.monitor();
    const profile = this.profile();
    const body: UpdateArtistsRequest = {
      mbids: this.mbids(),
      ...(monitor ? { monitor } : {}),
      ...(profile ? { profileId: profile === 'default' ? null : Number(profile) } : {}),
    };
    this.busy.set(true);
    this.message.set('');
    this.error.set('');
    try {
      const { updated } = await this.api.patch<UpdatedArtists>('artists', body);
      this.message.set(`Changed ${updated === 1 ? '1 artist' : `${updated} artists`}.`);
      this.monitor.set('');
      this.profile.set('');
      this.changed.emit();
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'That did not work');
    } finally {
      this.busy.set(false);
    }
  }
}
