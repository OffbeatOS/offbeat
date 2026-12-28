import { ChangeDetectionStrategy, Component, computed, output, signal } from '@angular/core';
import type { IndexersView } from '@offbeat/shared';
import { IndexerList } from '../indexers/indexer-list';
import { ProwlarrForm } from '../prowlarr/prowlarr-form';
import { SabnzbdForm } from '../sabnzbd/sabnzbd-form';
import { stepStyles } from './step-styles';

/** Optional step: Prowlarr or indexers find music, SABnzbd downloads it. */
@Component({
  selector: 'ob-downloads-step',
  imports: [IndexerList, ProwlarrForm, SabnzbdForm],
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
        Optional. With somewhere to search and SABnzbd, Offbeat finds and downloads the music you add. Without them you can
        still scan, browse, and play what you have. All of it can be set up later in Settings, Integrations.
      </p>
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
        <p class="about">Instead of Prowlarr, or beside it: add Usenet indexers with a Newznab API here.</p>
      </div>
      <ob-indexer-list (changed)="indexers.set(hasActive($event))" />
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
  protected readonly indexers = signal(false);
  protected readonly sabnzbd = signal(false);
  protected readonly ready = computed(() => (this.prowlarr() || this.indexers()) && this.sabnzbd());

  protected hasActive(view: IndexersView): boolean {
    return view.indexers.some((indexer) => indexer.enabled);
  }
}
