import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DOWNLOAD_CLIENT_NAMES, type DownloadClientView, type DownloadClientsView, type TorrentRules } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { Icon } from '../../shared/icon/icon';
import { DownloadClientForm } from '../download-clients/download-client-form';
import { SettingsSection } from './settings-section';

/** The download clients, in the order they are tried: add, change, and disconnect. */
@Component({
  selector: 'ob-download-clients-settings',
  imports: [RouterLink, Icon, SettingsSection, DownloadClientForm],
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

    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      border-top: 1px solid var(--divider);
    }

    li {
      display: flex;
      flex-direction: column;
      gap: 20px;
      padding: 18px 0;
      border-bottom: 1px solid var(--divider);
    }

    .row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px 16px;
    }

    .about {
      flex: 1 1 220px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }

    .name {
      font-size: 15px;
      font-weight: 600;
      overflow-wrap: anywhere;
    }

    .desc {
      font-size: 13px;
      line-height: 1.45;
      color: var(--text-3);
      overflow-wrap: anywhere;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .confirm {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 14px 16px;
      border-radius: var(--radius-input);
      background: var(--surface);
      border: 1px solid var(--border-sidebar);

      p {
        font-size: 13px;
        line-height: 1.5;
        color: var(--text-2);
      }
    }

    h3 {
      font-size: 17px;
      font-weight: 600;
    }

    .new {
      display: flex;
      flex-direction: column;
      gap: 20px;
    }

    .add {
      align-self: flex-start;
    }

    .error {
      font-size: 13px;
      line-height: 1.4;
      color: var(--status-failed);
    }
  `,
  template: `
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Integrations</a>
    <ob-settings-section
      heading="Download clients"
      description="They download from Usenet, or torrents. Offbeat sends the releases it finds to the first one that takes them, then imports the finished files into your library."
    >
      @if (view(); as v) {
        @if (v.clients.length) {
          <ul>
            @for (client of v.clients; track client.id) {
              <li>
                @if (open() === client.id) {
                  <h3>{{ client.name }}</h3>
                  <ob-download-client-form [client]="client" (saved)="show($event)" (cancelled)="open.set(null)" />
                } @else {
                  <div class="row">
                    <div class="about">
                      <span class="name">{{ client.name }}</span>
                      <span class="desc">{{ describe(client) }}</span>
                    </div>
                    <button class="btn btn-outline btn-sm" type="button" [attr.aria-label]="'Edit ' + client.name" (click)="edit(client.id)">Edit</button>
                    @if (confirming() !== client.id) {
                      <button class="btn btn-ghost btn-sm" type="button" [attr.aria-label]="'Disconnect ' + client.name" (click)="confirming.set(client.id)">
                        Disconnect
                      </button>
                    }
                  </div>
                  @if (confirming() === client.id) {
                    <div class="confirm" role="group" [attr.aria-label]="'Disconnect ' + client.name">
                      <p>
                        Offbeat forgets this client and its login. Downloads it is busy with go on there, but Offbeat no longer
                        follows or imports them. To only stop sending it new ones, edit it and turn it off.
                      </p>
                      <div class="actions">
                        <button class="btn btn-outline btn-sm" type="button" [disabled]="busy()" (click)="disconnect(client.id)">
                          {{ busy() ? 'Disconnecting' : 'Disconnect' }}
                        </button>
                        <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" (click)="confirming.set(null)">Keep</button>
                      </div>
                    </div>
                  }
                }
              </li>
            }
          </ul>
        }
        @if (error()) {
          <p class="error" role="alert">{{ error() }}</p>
        }
        @if (adding()) {
          <div class="new">
            <h3>{{ v.clients.length ? 'Add a download client' : 'Connect a download client' }}</h3>
            <ob-download-client-form
              submitLabel="Connect"
              [suggestedPathMap]="v.suggestedPathMap"
              [nextPriority]="nextPriority()"
              (saved)="show($event)"
              (cancelled)="open.set(null)"
            />
          </div>
        } @else {
          <button class="btn btn-outline add" type="button" (click)="edit('new')">Add Download Client</button>
        }
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class DownloadClientsSettings implements OnInit {
  private readonly api = inject(Api);
  protected readonly view = signal<DownloadClientsView | null>(null);
  /** The client being edited, or `new`. */
  protected readonly open = signal<string | null>(null);
  protected readonly confirming = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly adding = computed(() => this.open() === 'new');
  protected readonly nextPriority = computed(() => Math.max(0, ...(this.view()?.clients ?? []).map((c) => c.priority)) + 1);

  async ngOnInit() {
    try {
      this.view.set(await this.api.get<DownloadClientsView>('settings/download-clients'));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load the download clients');
    }
  }

  protected describe({ kind, name, url, category, enabled, torrents }: DownloadClientView): string {
    const program = DOWNLOAD_CLIENT_NAMES[kind];
    return [name === program ? '' : program, url, `category ${category}`, torrents?.seeding ? sharing(torrents.seeding) : '', enabled ? '' : 'off'].filter(Boolean).join(', ');
  }

  protected edit(id: string) {
    this.open.set(id);
    this.confirming.set(null);
    this.error.set('');
  }

  protected show(view: DownloadClientsView) {
    this.view.set(view);
    this.open.set(null);
    this.confirming.set(null);
  }

  protected async disconnect(id: string) {
    this.busy.set(true);
    this.error.set('');
    try {
      this.show(await this.api.delete<DownloadClientsView>(`settings/download-clients/${id}`));
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}

/** "shares to ratio 2 or for 48 hours" */
function sharing({ ratio, hours }: NonNullable<TorrentRules['seeding']>): string {
  const limits = [ratio === null ? '' : `to ratio ${ratio}`, hours === null ? '' : `for ${hours} ${hours === 1 ? 'hour' : 'hours'}`];
  return `shares ${limits.filter(Boolean).join(' or ')}`;
}
