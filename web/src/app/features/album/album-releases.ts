import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { AlbumReleases, FoundRelease } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { QUALITY_LABEL } from '../../shared/catalog/quality';
import { formatBytes, signed } from '../../shared/format';
import { Modal } from '../../shared/modal/modal';

/** Admins: a window with what the indexers have for this album, and why each does or does not match. */
@Component({
  selector: 'ob-album-releases',
  imports: [RouterLink, Modal],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      display: contents;
    }

    .content {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .note {
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-3);
    }

    .note a {
      color: var(--text-2);
      text-decoration: underline;
    }

    .error {
      font-size: 13px;
      color: var(--status-failed);
    }

    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      border-top: 1px solid var(--divider);
    }

    li {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 12px;
      border-bottom: 1px solid var(--surface-input);
    }

    .about {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    li .btn {
      flex-shrink: 0;
    }

    .name {
      font-size: 14px;
      font-weight: 500;
      overflow-wrap: anywhere;
    }

    .rejected .name {
      color: var(--text-3);
    }

    .facts,
    .why {
      font-size: 12px;
      line-height: 1.5;
      color: var(--text-3);
    }

    .rejected .why {
      color: var(--text-2);
    }

    .toggle {
      align-self: flex-start;
    }
  `,
  template: `
    <ob-modal heading="Find Releases" [sub]="name()">
      @if (!busy()) {
        <button modal-actions class="btn btn-outline btn-sm" type="button" (click)="find()">Search Again</button>
      }
      <div class="content">
        @if (busy()) {
          <p class="note" role="status">Searching your indexers. This can take a while.</p>
        }
        @if (error()) {
          <p class="error" role="alert">{{ error() }}</p>
        } @else if (result(); as r) {
          <p class="note" role="status">
            {{ summary() }}
            @if (sent()) {
              Sent to your download client. Follow it in <a routerLink="/activity">Activity</a>.
            } @else if (!r.canDownload && r.releases.length) {
              To download from here, connect a download client in <a routerLink="/settings/integrations/download-clients">Settings</a>.
            } @else if (missingClient(); as kind) {
              To download the {{ kind }}, connect a client for them in <a routerLink="/settings/integrations/download-clients">Settings</a>.
            }
          </p>
          @if (r.problems?.length) {
            <p class="note">Not searched everywhere. {{ r.problems!.join(' ') }}</p>
          }
          @if (shown().length) {
            <ul>
              @for (release of shown(); track release.id) {
                <li [class.rejected]="!release.accepted">
                  <div class="about">
                    <span class="name">{{ release.title }}</span>
                    <span class="facts">{{ facts(release) }}</span>
                    @if (release.reasons.length) {
                      <span class="why">{{ release.reasons.join('. ') }}</span>
                    }
                    @if (scoring(release); as line) {
                      <span class="why">{{ line }}</span>
                    }
                    @if (failed()?.id === release.id) {
                      <span class="error" role="alert">{{ failed()!.message }}</span>
                    }
                  </div>
                  @if (r.downloadable.includes(release.protocol)) {
                    <button
                      class="btn btn-outline btn-sm"
                      type="button"
                      [disabled]="!!sending() || sent() === release.id"
                      [attr.aria-label]="'Download ' + release.title"
                      (click)="download(release)"
                    >
                      {{ sending() === release.id ? 'Sending' : sent() === release.id ? 'Sent' : 'Download' }}
                    </button>
                  }
                </li>
              }
            </ul>
          }
          @if (rejected().length) {
            <button class="btn btn-ghost btn-sm toggle" type="button" [attr.aria-expanded]="showRejected()" (click)="showRejected.set(!showRejected())">
              {{ showRejected() ? 'Hide' : 'Show' }} {{ rejected().length }} that did not match
            </button>
          }
        }
      </div>
    </ob-modal>
  `,
})
export class AlbumReleasesPanel {
  private readonly api = inject(Api);
  private readonly modal = viewChild.required(Modal);
  readonly mbid = input.required<string>();
  /** The album and artist, to say what this is about. */
  readonly name = input('');

  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly result = signal<AlbumReleases | null>(null);
  protected readonly showRejected = signal(false);
  /** Release ids: the one being sent, the last one sent, and the last one refused. */
  protected readonly sending = signal<string | null>(null);
  protected readonly sent = signal<string | null>(null);
  protected readonly failed = signal<{ id: string; message: string } | null>(null);

  protected readonly accepted = computed(() => (this.result()?.releases ?? []).filter((r) => r.accepted));
  protected readonly rejected = computed(() => (this.result()?.releases ?? []).filter((r) => !r.accepted));
  protected readonly shown = computed(() => (this.showRejected() ? [...this.accepted(), ...this.rejected()] : this.accepted()));
  protected readonly summary = computed(() => {
    const matches = this.accepted().length;
    if (matches) return `${matches} ${matches === 1 ? 'release matches' : 'releases match'}, best first.`;
    return this.rejected().length ? 'Nothing matches this album.' : 'Your indexers have nothing for this album.';
  });

  /** What is shown but cannot be downloaded, for want of a client. */
  protected readonly missingClient = computed(() => {
    const downloadable = this.result()?.downloadable ?? [];
    const missing = this.accepted().find((release) => !downloadable.includes(release.protocol));
    return missing ? (missing.protocol === 'torrent' ? 'torrents' : 'Usenet releases') : null;
  });

  constructor() {
    // Another album: its page reuses this component.
    effect(() => {
      this.mbid();
      this.result.set(null);
      this.error.set('');
      this.showRejected.set(false);
      this.sent.set(null);
      this.failed.set(null);
    });
  }

  protected facts(release: FoundRelease): string {
    return [
      QUALITY_LABEL[release.quality],
      release.sizeBytes ? formatBytes(release.sizeBytes) : '',
      release.protocol === 'torrent' ? 'torrent' : '',
      release.indexer,
      release.ageDays !== null ? `${release.ageDays} ${release.ageDays === 1 ? 'day' : 'days'} old` : '',
      release.seeders !== null ? `${release.seeders} ${release.seeders === 1 ? 'seeder' : 'seeders'}` : '',
      `${release.confidence}% match`,
    ]
      .filter(Boolean)
      .join(', ');
  }

  /** Where the score comes from, and whether it keeps Offbeat from picking this one by itself. */
  protected scoring({ score }: FoundRelease): string {
    if (!score) return '';
    const parts = score.rules.map((rule) => `${rule.name} ${rule.score === null ? 'says never' : signed(rule.score)}`);
    const refused = { never: 'Not picked automatically because of a rule. ', 'too low': 'Not picked automatically, below your lowest score. ' };
    return `${score.refused ? refused[score.refused] : ''}Score ${score.total}${parts.length ? `: ${parts.join(', ')}` : ', no rule fits'}`;
  }

  protected async download(release: FoundRelease) {
    if (this.sending()) return;
    const mbid = this.mbid();
    this.sending.set(release.id);
    this.failed.set(null);
    try {
      await this.api.post(`albums/${mbid}/download`, { releaseId: release.id });
      if (mbid === this.mbid()) this.sent.set(release.id);
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'Could not send this to the download client';
      if (mbid === this.mbid()) this.failed.set({ id: release.id, message });
    } finally {
      this.sending.set(null);
    }
  }

  /** Opens the window, and searches unless it has already. Nothing downloads until a release is chosen. */
  open() {
    this.modal().open();
    if (!this.result()) void this.find();
  }

  protected async find() {
    if (this.busy()) return;
    const mbid = this.mbid();
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.api.get<AlbumReleases>(`albums/${mbid}/releases`);
      if (mbid === this.mbid()) {
        this.result.set(result);
        this.sent.set(null);
        this.failed.set(null);
      }
    } catch (error) {
      if (mbid === this.mbid()) this.error.set(error instanceof ApiError ? error.message : 'Could not search');
    } finally {
      this.busy.set(false);
    }
  }
}
