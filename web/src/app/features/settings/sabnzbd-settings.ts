import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Icon } from '../../shared/icon/icon';
import { SabnzbdForm } from '../sabnzbd/sabnzbd-form';
import { SettingsSection } from './settings-section';

/** Connect, change, or disconnect SABnzbd. */
@Component({
  selector: 'ob-sabnzbd-settings',
  imports: [RouterLink, Icon, SettingsSection, SabnzbdForm],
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

    .also {
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-3);

      a {
        color: var(--text-2);
        text-decoration: underline;
      }
    }
  `,
  template: `
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Integrations</a>
    <ob-settings-section
      heading="SABnzbd"
      description="Downloads from Usenet. Offbeat sends it the releases it finds through Prowlarr, then imports what it finished into your library."
    >
      <ob-sabnzbd-form />
      <p class="also">
        Offbeat must be able to open the folder SABnzbd puts finished downloads in. If the two see it at different paths,
        say where it is in <a routerLink="/settings/library">Settings, Library</a>.
      </p>
    </ob-settings-section>
  `,
})
export class SabnzbdSettings {}
