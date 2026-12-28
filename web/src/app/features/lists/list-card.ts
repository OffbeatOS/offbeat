import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ListNotFound, ListRequest, ListResolveRequest, ListSuggestion, ListSuggestionRequest, ListView, ListsView } from '@offbeat/shared';
import { Api } from '../../core/api';
import { timeAgo, timeUntil } from '../../shared/format';
import { count, worker } from '../manage/manage-parts';
import { FindMusic } from './find-music';
import { ListForm } from './list-form';
import { listStyles } from './list-styles';
import { MODES, describeSource, itemLink, itemName } from './list-text';

/** One import list: how it stands, what it suggests, and what it could not find. */
@Component({
  selector: 'ob-list-card',
  imports: [RouterLink, FindMusic, ListForm],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    listStyles,
    `
      :host {
        padding: 18px 0;
        border-bottom: 1px solid var(--divider);
        gap: 16px;
      }

      .head {
        display: flex;
        align-items: flex-start;
        flex-wrap: wrap;
        gap: 10px 16px;
      }

      h3 {
        font-size: 15px;
        overflow-wrap: anywhere;
      }

      .off h3 {
        color: var(--text-3);
      }
    `,
  ],
  template: `
    @if (editing()) {
      <ob-list-form [list]="list()" [folders]="folders()" [lastfm]="lastfm()" (saved)="done($event)" (cancelled)="editing.set(false)" />
    } @else {
      <div class="head" [class.off]="!list().enabled">
        <div class="what">
          <h3>{{ list().name }}</h3>
          <span class="note">{{ about() }}</span>
          <span class="note" role="status">{{ standing() }}</span>
          @if (list().error; as error) {
            <span class="error">{{ error }}</span>
          }
        </div>
        @if (removing()) {
          <div class="part" role="group" [attr.aria-label]="'Remove ' + list().name">
            <p class="note">Offbeat no longer checks this list. What it added stays in your library.</p>
            <div class="actions">
              <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" (click)="remove()">{{ work.busy() ? 'Removing' : 'Remove List' }}</button>
              <button class="btn btn-ghost btn-sm" type="button" (click)="removing.set(false)">Keep</button>
            </div>
          </div>
        } @else {
          <div class="actions">
            @if (list().enabled) {
              <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy() || list().state !== 'idle'" [attr.aria-label]="'Check ' + list().name + ' now'" (click)="check()">Check Now</button>
            }
            <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="(list().enabled ? 'Turn off ' : 'Turn on ') + list().name" (click)="flip()">
              {{ list().enabled ? 'Turn Off' : 'Turn On' }}
            </button>
            <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Edit ' + list().name" (click)="editing.set(true)">Edit</button>
            <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Remove ' + list().name" (click)="removing.set(true)">Remove</button>
          </div>
        }
      </div>

      @if (list().suggestions.length) {
        <section class="part">
          <h4>Suggested</h4>
          <ul class="rows">
            @for (item of list().suggestions; track item.mbid) {
              <li>
                <span class="what">
                  <a [routerLink]="itemLink(item)">{{ itemName(item) }}</a>
                  @if (item.note) {
                    <span class="note">{{ item.note }}</span>
                  }
                </span>
                <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Add ' + itemName(item)" (click)="decide(item, 'add')">
                  {{ deciding() === item.mbid ? 'Adding' : 'Add' }}
                </button>
                <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Never add ' + itemName(item)" (click)="decide(item, 'exclude')">Never Add</button>
              </li>
            }
          </ul>
        </section>
      }

      @if (list().notFound.length || list().leftOut) {
        <section class="part">
          <h4>Not found</h4>
          <p class="note">
            @if (list().notFound.length) {
              Offbeat could not tell for certain what these are on MusicBrainz, so it did not add them.
            }
            @if (list().leftOut) {
              You left out {{ count(list().leftOut, 'entry', 'entries') }}.
              <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" (click)="bringBack()">Bring Back</button>
            }
          </p>
          <ul [class.rows]="list().notFound.length">
            @for (item of missing(); track item.key) {
              <li>
                <span class="what">{{ itemName(item) }}</span>
                @if (finding() === item.key) {
                  <button class="btn btn-ghost btn-sm" type="button" (click)="finding.set(null)">Cancel</button>
                  <ob-find-music action="Add This" [kind]="item.kind" [start]="wordsOf(item)" [busy]="work.busy()" (picked)="answer(item, $event.mbid)" />
                } @else {
                  <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Find ' + itemName(item)" (click)="finding.set(item.key)">Find</button>
                  <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Leave out ' + itemName(item)" (click)="answer(item, null)">Leave Out</button>
                }
              </li>
            }
          </ul>
          @if (list().notFound.length > missing().length) {
            <button class="btn btn-ghost btn-sm start" type="button" (click)="all.set(true)">Show All {{ list().notFound.length }}</button>
          }
        </section>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
    }
  `,
})
export class ListCard {
  private readonly api = inject(Api);
  readonly list = input.required<ListView>();
  readonly folders = input<ListsView['rootFolders']>([]);
  readonly lastfm = input(false);
  readonly changed = output<ListsView>();

  protected readonly editing = signal(false);
  protected readonly removing = signal(false);
  /** The not found entry being looked for. */
  protected readonly finding = signal<string | null>(null);
  protected readonly deciding = signal<string | null>(null);
  protected readonly all = signal(false);
  protected readonly work = worker();
  protected readonly count = count;
  protected readonly itemName = itemName;
  protected readonly itemLink = itemLink;
  protected readonly missing = computed(() => (this.all() ? this.list().notFound : this.list().notFound.slice(0, 5)));

  protected readonly about = computed(() => {
    const { source, mode, maxPerRun, every } = this.list();
    const does = MODES.find((m) => m.value === mode)!.label;
    return `${describeSource(source)}. ${does}, at most ${maxPerRun} every ${every}.`;
  });
  protected readonly standing = computed(() => {
    const { enabled, state, lastRunAt, nextRunAt, left } = this.list();
    if (state === 'running') return 'Checking now. This can take a few minutes.';
    if (state === 'waiting') return 'Waiting for another list.';
    const last = lastRunAt ? `Checked ${timeAgo(lastRunAt)}.` : 'Not checked yet.';
    if (!enabled) return `Off. ${last}`;
    const more = left ? ` About ${left} more to go.` : '';
    return `${last}${more}${nextRunAt ? ` Next in ${timeUntil(nextRunAt)}.` : ''}`;
  });

  protected readonly wordsOf = ({ name, artistName }: ListNotFound) => [artistName, name].filter(Boolean).join(' ');

  protected check() {
    return this.act(() => this.api.post<ListsView>(`${this.path()}/check`));
  }

  protected remove() {
    return this.act(() => this.api.delete<ListsView>(this.path()));
  }

  protected flip() {
    const { source, name, mode, monitorAlbums, profileId, rootFolderId, search, maxPerRun, every, enabled } = this.list();
    // Without its address, the server keeps the one it has.
    const kept = source.kind === 'address' ? { kind: source.kind, items: source.items } : source;
    const body: ListRequest = { name, mode, monitorAlbums, profileId, rootFolderId, search, maxPerRun, every, source: kept, enabled: !enabled };
    return this.act(() => this.api.put<ListsView>(this.path(), body));
  }

  protected async decide(item: ListSuggestion, action: ListSuggestionRequest['action']) {
    if (action === 'add') this.deciding.set(item.mbid);
    await this.act(() => this.api.post<ListsView>(`${this.path()}/suggestions`, { mbid: item.mbid, action } satisfies ListSuggestionRequest));
    this.deciding.set(null);
  }

  protected answer(item: ListNotFound, mbid: string | null) {
    return this.act(() => this.api.post<ListsView>(`${this.path()}/not-found`, { key: item.key, mbid } satisfies ListResolveRequest));
  }

  protected bringBack() {
    return this.act(() => this.api.delete<ListsView>(`${this.path()}/not-found`));
  }

  protected done(view: ListsView) {
    this.editing.set(false);
    this.changed.emit(view);
  }

  private path() {
    return `settings/lists/${this.list().id}`;
  }

  private act(request: () => Promise<ListsView>) {
    return this.work.run(async () => {
      const view = await request();
      this.finding.set(null);
      this.changed.emit(view);
    });
  }
}
