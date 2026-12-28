import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Icon } from '../../shared/icon/icon';
import { ProwlarrForm } from '../prowlarr/prowlarr-form';
import { SettingsSection } from './settings-section';

/** Connect, change, or disconnect Prowlarr. */
@Component({
  selector: 'ob-prowlarr-settings',
  imports: [RouterLink, Icon, SettingsSection, ProwlarrForm],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .back {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-bottom: 16px;
      font-size: 13px;
      font-weight: 500;
      color: var(--text-3);

      &:hover {
        color: var(--text);
      }
    }
  `,
  template: `
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Integrations</a>
    <ob-settings-section
      heading="Prowlarr"
      description="Optional. Your indexers stay in Prowlarr, and Offbeat searches them for the music you want, and you can look yourself: open an album and choose Find Releases."
    >
      <ob-prowlarr-form />
    </ob-settings-section>
  `,
})
export class ProwlarrSettings {}
