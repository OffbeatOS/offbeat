import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { IndexersView } from '@offbeat/shared';
import { IndexerList } from '../indexers/indexer-list';
import { Icon } from '../../shared/icon/icon';
import { SettingsSection } from './settings-section';

/** Newznab and Torznab indexers added in Offbeat itself, and how the check for new posts is doing. */
@Component({
  selector: 'ob-indexers-settings',
  imports: [RouterLink, Icon, SettingsSection, IndexerList],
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

    section {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-width: 640px;
    }

    h3 {
      font-size: 17px;
      font-weight: 600;
    }

    section p {
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-3);
    }

    section .error {
      color: var(--status-failed);
      white-space: pre-line;
    }
  `,
  template: `
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Integrations</a>
    <ob-settings-section
      heading="Indexers"
      description="Usenet indexers with a Newznab API, and torrent sites with a Torznab address, such as the ones Jackett gives. Offbeat searches them itself. Use these, Prowlarr, or both. Prowlarr's indexers do not need to be added here again."
    >
      <ob-indexer-list (changed)="view.set($event)" />
      <section>
        <h3>New posts</h3>
        <p>
          About every 15 minutes, Offbeat reads the newest music posts of each indexer and of Prowlarr, and downloads the ones
          you are missing. It needs a download client, and Search automatically in
          <a routerLink="/settings/library">Library</a>. {{ checked() }}
        </p>
        @if (view()?.newPosts?.error; as error) {
          <p class="error">{{ error }}</p>
        }
      </section>
    </ob-settings-section>
  `,
})
export class IndexersSettings {
  protected readonly view = signal<IndexersView | null>(null);
  protected readonly checked = computed(() => {
    const view = this.view();
    if (!view) return '';
    const at = view.newPosts.checkedAt;
    return at ? `Last checked ${new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` : 'Not checked yet.';
  });
}
