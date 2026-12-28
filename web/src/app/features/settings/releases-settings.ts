import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import type { ReleaseRulesView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { ReleasePreferences } from './release-preferences';
import { ReleaseRules } from './release-rules';
import { SettingsSection } from './settings-section';

/** How Offbeat chooses a release by itself, beyond the qualities in Settings, Library. */
@Component({
  selector: 'ob-releases-settings',
  imports: [SettingsSection, ReleasePreferences, ReleaseRules],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .error {
      font-size: 13px;
      color: var(--status-failed);
    }
  `,
  template: `
    <ob-settings-section
      heading="Releases"
      description="How Offbeat chooses when it downloads by itself. Quality, which you set in Library, always comes first. With Find Releases on an album's page you can still download anything."
    >
      @if (view(); as v) {
        <ob-release-preferences [view]="v" (changed)="view.set($event)" />
        <ob-release-rules [view]="v" (changed)="view.set($event)" />
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class ReleasesSettings implements OnInit {
  private readonly api = inject(Api);
  protected readonly view = signal<ReleaseRulesView | null>(null);
  protected readonly error = signal('');

  async ngOnInit() {
    try {
      this.view.set(await this.api.get<ReleaseRulesView>('settings/release-rules'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load these settings');
    }
  }
}
