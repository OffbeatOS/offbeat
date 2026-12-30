import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, output, signal } from '@angular/core';
import type { DownloadClientsView, IndexersView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { Icon } from '../../shared/icon/icon';
import { DownloadClientForm } from '../download-clients/download-client-form';
import { IndexerList } from '../indexers/indexer-list';
import { ProwlarrForm } from '../prowlarr/prowlarr-form';
import { stepStyles } from './step-styles';

/** Optional step: Prowlarr or indexers find music, a download client gets it. */
@Component({
  selector: 'ob-downloads-step',
  imports: [DownloadClientForm, Icon, IndexerList, ProwlarrForm],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    stepStyles,
    `
      section {
        display: flex;
        flex-direction: column;
        gap: 18px;
        padding-top: 28px;
        border-top: 1px solid var(--border-sidebar);
      }

      h2 {
        font-size: 17px;
        font-weight: 600;
      }

      .about {
        margin-top: 4px;
        font-size: 13px;
        line-height: 1.5;
        color: var(--text-3);
      }

      .connected {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 13px;
        font-weight: 500;
        color: var(--text-2);
      }

      .error {
        font-size: 13px;
        color: var(--status-failed);
      }
    `,
  ],
  template: `
    <div class="intro">
      <h1>Downloads</h1>
      <p>
        Optional. With somewhere to search and a download client, Offbeat finds and downloads the music you add. Without them you can
        still scan, browse, and play what you have. All of it can be set up later in Settings, Integrations.
      </p>
      <p>Only download music you have the right to. What you connect and download is your responsibility.</p>
    </div>
    <section>
      <div>
        <h2>Prowlarr</h2>
        <p class="about">Finds music, by searching the indexers you have there. Leave it out if you do not use it.</p>
      </div>
      <ob-prowlarr-form submitLabel="Connect Prowlarr" [allowDisconnect]="false" [quiet]="true" (changed)="prowlarr.set($event.configured)" />
    </section>
    <section>
      <div>
        <h2>Indexers</h2>
        <p class="about">Instead of Prowlarr, or beside it: add Usenet indexers with a Newznab API, or torrent indexers with a Torznab address, here.</p>
      </div>
      <ob-indexer-list (changed)="indexers.set(hasActive($event))" />
    </section>
    <section>
      <div>
        <h2>Download client</h2>
        <p class="about">SABnzbd or NZBGet for Usenet, or qBittorrent, Transmission, or Deluge for torrents. Offbeat imports the finished files.</p>
      </div>
      @if (downloads(); as v) {
        @if (v.clients.length) {
          @for (client of v.clients; track client.id) {
            <span class="connected" role="status">
              <ob-icon name="check" [size]="14" [strokeWidth]="2.6" />{{ client.name }} is connected
            </span>
          }
        } @else {
          <ob-download-client-form
            submitLabel="Connect Download Client"
            [simple]="true"
            [suggestedPathMap]="v.suggestedPathMap"
            (saved)="downloads.set($event)"
          />
        }
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </section>
    <div class="actions">
      <span></span>
      <button class="btn" [class]="ready() ? 'btn-primary' : 'btn-ghost'" type="button" (click)="done.emit()">
        {{ ready() ? 'Continue' : 'Skip for now' }}
      </button>
    </div>
  `,
})
export class DownloadsStep implements OnInit {
  private readonly api = inject(Api);
  readonly done = output();
  protected readonly prowlarr = signal(false);
  protected readonly indexers = signal(false);
  protected readonly downloads = signal<DownloadClientsView | null>(null);
  protected readonly error = signal('');
  protected readonly ready = computed(() => (this.prowlarr() || this.indexers()) && !!this.downloads()?.clients.length);

  async ngOnInit() {
    try {
      this.downloads.set(await this.api.get<DownloadClientsView>('settings/download-clients'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load the download clients');
    }
  }

  protected hasActive(view: IndexersView): boolean {
    return view.indexers.some((indexer) => indexer.enabled);
  }
}
