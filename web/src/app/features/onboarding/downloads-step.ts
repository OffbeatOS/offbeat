import { ChangeDetectionStrategy, Component, computed, output, signal } from '@angular/core';
import { ProwlarrForm } from '../prowlarr/prowlarr-form';
import { SabnzbdForm } from '../sabnzbd/sabnzbd-form';
import { stepStyles } from './step-styles';

/** Optional step: Prowlarr finds music, SABnzbd downloads it. */
@Component({
  selector: 'ob-downloads-step',
  imports: [ProwlarrForm, SabnzbdForm],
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
    `,
  ],
  template: `
    <div class="intro">
      <h1>Downloads</h1>
      <p>
        Optional. With both connected, Offbeat finds and downloads the music you add. Without them you can still scan,
        browse, and play what you have. Both can be set up later in Settings, Integrations.
      </p>
    </div>
    <section>
      <div>
        <h2>Prowlarr</h2>
        <p class="about">Finds music. Offbeat searches your indexers through it.</p>
      </div>
      <ob-prowlarr-form submitLabel="Connect Prowlarr" [allowDisconnect]="false" [quiet]="true" (changed)="prowlarr.set($event.configured)" />
    </section>
    <section>
      <div>
        <h2>SABnzbd</h2>
        <p class="about">
          Downloads from Usenet. Offbeat needs to open the folder SABnzbd puts finished downloads in, so mount it in both.
          If they see it at different paths, say so in Settings, Library afterwards.
        </p>
      </div>
      <ob-sabnzbd-form submitLabel="Connect SABnzbd" [allowDisconnect]="false" [quiet]="true" (changed)="sabnzbd.set($event.configured)" />
    </section>
    <div class="actions">
      <span></span>
      <button class="btn" [class]="ready() ? 'btn-primary' : 'btn-ghost'" type="button" (click)="done.emit()">
        {{ ready() ? 'Continue' : 'Skip for now' }}
      </button>
    </div>
  `,
})
export class DownloadsStep {
  readonly done = output();
  protected readonly prowlarr = signal(false);
  protected readonly sabnzbd = signal(false);
  protected readonly ready = computed(() => this.prowlarr() && this.sabnzbd());
}
