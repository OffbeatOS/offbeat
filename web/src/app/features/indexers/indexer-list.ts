import { ChangeDetectionStrategy, Component, type OnInit, inject, output, signal } from '@angular/core';
import type { IndexerRequest, IndexerView, IndexersView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { IndexerForm } from './indexer-form';

/** The indexers added in Offbeat: adding, changing, turning off, and removing. Used by the setup wizard and by Settings. */
@Component({
  selector: 'ob-indexer-list',
  imports: [IndexerForm],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: 20px;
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
      flex-wrap: wrap;
      gap: 12px 16px;
      padding: 14px 0;
      border-bottom: 1px solid var(--divider);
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

    .off .name {
      color: var(--text-3);
    }

    .facts,
    .paused,
    .confirm p {
      font-size: 13px;
      line-height: 1.45;
      color: var(--text-3);
      overflow-wrap: anywhere;
    }

    .paused {
      color: var(--status-failed);
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }

    .confirm,
    ob-indexer-form {
      flex: 1 1 100%;
    }

    .confirm {
      display: flex;
      flex-direction: column;
      gap: 12px;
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
    @if (view(); as v) {
      @if (v.indexers.length) {
        <ul>
          @for (indexer of v.indexers; track indexer.id) {
            <li [class.off]="!indexer.enabled">
              @if (editing() === indexer.id) {
                <ob-indexer-form [indexer]="indexer" (saved)="show($event)" (cancelled)="editing.set(null)" />
              } @else {
                <div class="about">
                  <span class="name">{{ indexer.name }}</span>
                  <span class="facts">{{ facts(indexer) }}</span>
                  @if (indexer.enabled && indexer.paused; as paused) {
                    <span class="paused">{{ pauseLine(paused) }}</span>
                  }
                </div>
                @if (removing() === indexer.id) {
                  <div class="confirm" role="group" [attr.aria-label]="'Remove ' + indexer.name">
                    <p>Offbeat will no longer search {{ indexer.name }} and forgets its key. Downloads that already started go on.</p>
                    <div class="actions">
                      <button class="btn btn-outline btn-sm" type="button" [disabled]="busy()" (click)="remove(indexer)">
                        {{ busy() ? 'Removing' : 'Remove Indexer' }}
                      </button>
                      <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" (click)="removing.set(null)">Keep</button>
                    </div>
                  </div>
                } @else {
                  <div class="actions">
                    <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" [attr.aria-label]="(indexer.enabled ? 'Turn off ' : 'Turn on ') + indexer.name" (click)="flip(indexer)">
                      {{ indexer.enabled ? 'Turn Off' : 'Turn On' }}
                    </button>
                    <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" [attr.aria-label]="'Edit ' + indexer.name" (click)="edit(indexer.id)">Edit</button>
                    <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy()" [attr.aria-label]="'Remove ' + indexer.name" (click)="removing.set(indexer.id)">Remove</button>
                  </div>
                }
              }
            </li>
          }
        </ul>
      }
      @if (editing() === 'new') {
        <ob-indexer-form (saved)="show($event)" (cancelled)="editing.set(null)" />
      } @else {
        <button class="btn btn-outline btn-sm add" type="button" (click)="edit('new')">Add an Indexer</button>
      }
    }
    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
  `,
})
export class IndexerList implements OnInit {
  private readonly api = inject(Api);
  /** The indexers as they now stand: once loaded, and after each change. */
  readonly changed = output<IndexersView>();

  protected readonly view = signal<IndexersView | null>(null);
  /** The id being changed, or `new`. */
  protected readonly editing = signal<string | null>(null);
  protected readonly removing = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  ngOnInit() {
    return this.run(() => this.api.get<IndexersView>('settings/indexers'));
  }

  protected facts(indexer: IndexerView): string {
    return [indexer.enabled ? '' : 'Off', indexer.kind === 'torznab' ? 'Torrents' : '', new URL(indexer.url).host, indexer.keyEnding ? `key ending in ${indexer.keyEnding}` : 'no key', `priority ${indexer.priority}`].filter(Boolean).join(', ');
  }

  protected pauseLine({ until, reason }: { until: string; reason: string }): string {
    const time = new Date(until);
    const sameDay = time.toDateString() === new Date().toDateString();
    const at = `${sameDay ? 'at' : 'tomorrow at'} ${time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    return `${reason.replace(/\.$/, '')}. Offbeat tries again ${at}.`;
  }

  protected edit(id: string) {
    this.error.set('');
    this.removing.set(null);
    this.editing.set(id);
  }

  protected flip({ id, name, url, categories, priority, enabled }: IndexerView) {
    const body: IndexerRequest = { name, url, categories, priority, enabled: !enabled };
    return this.run(() => this.api.put<IndexersView>(`settings/indexers/${id}`, body));
  }

  protected remove(indexer: IndexerView) {
    return this.run(() => this.api.delete<IndexersView>(`settings/indexers/${indexer.id}`));
  }

  protected show(view: IndexersView) {
    this.view.set(view);
    this.editing.set(null);
    this.removing.set(null);
    this.changed.emit(view);
  }

  private async run(action: () => Promise<IndexersView>) {
    this.busy.set(true);
    this.error.set('');
    try {
      this.show(await action());
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(false);
    }
  }
}
