import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ListsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { timeAgo } from '../../shared/format';
import { ListCard } from '../lists/list-card';
import { ListForm } from '../lists/list-form';
import { listStyles } from '../lists/list-styles';
import { itemLink, itemName } from '../lists/list-text';
import { SettingsSection } from './settings-section';

/** While a list is being checked, how often to see how it goes. */
const LOOK_AGAIN_MS = 3000;
/** History shown before asking for the rest. */
const RECENT = 10;

/** Settings, Lists (admins): what Offbeat adds from elsewhere by itself. */
@Component({
  selector: 'ob-lists-settings',
  imports: [RouterLink, ListCard, ListForm, SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    listStyles,
    `
      .cards {
        border-top: 1px solid var(--divider);
      }

      .when {
        font-size: 13px;
        color: var(--text-3);
      }
    `,
  ],
  template: `
    <ob-settings-section
      heading="Lists"
      description="Offbeat checks these lists and adds a few artists or albums from them each time. What leaves a list stays in your library."
    >
      @if (view(); as v) {
        @if (v.lists.length) {
          <div class="cards">
            @for (list of v.lists; track list.id) {
              <ob-list-card [list]="list" [folders]="v.rootFolders" [lastfm]="v.lastfm" (changed)="show($event)" />
            }
          </div>
        }
        @if (adding()) {
          <ob-list-form [folders]="v.rootFolders" [lastfm]="v.lastfm" (saved)="show($event); adding.set(false)" (cancelled)="adding.set(false)" />
        } @else {
          <button class="btn btn-outline btn-sm start" type="button" (click)="adding.set(true)">Add a List</button>
        }
        <p class="note">
          What you removed from your library or blocked in Discover is never added by a list.
          <a class="text-link" routerLink="exclusions">See what is never added</a>
        </p>
        @if (v.history.length) {
          <section class="part">
            <h3>Recently added</h3>
            <ul class="rows">
              @for (item of all() ? v.history : v.history.slice(0, recent); track $index) {
                <li>
                  <span class="what">
                    <a [routerLink]="itemLink(item)">{{ itemName(item) }}</a>
                    <span class="note">{{ item.list ?? 'New album, found in an update from MusicBrainz' }}</span>
                  </span>
                  <span class="when">{{ timeAgo(item.at) }}</span>
                </li>
              }
            </ul>
            @if (!all() && v.history.length > recent) {
              <button class="btn btn-ghost btn-sm start" type="button" (click)="all.set(true)">Show More</button>
            }
          </section>
        }
      }
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class ListsSettings {
  private readonly api = inject(Api);
  protected readonly view = signal<ListsView | null>(null);
  protected readonly adding = signal(false);
  protected readonly all = signal(false);
  protected readonly error = signal('');
  protected readonly recent = RECENT;
  protected readonly itemName = itemName;
  protected readonly itemLink = itemLink;
  protected readonly timeAgo = (iso: string) => timeAgo(iso);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gone = false;
  /** Goes up with every answer shown, so that one asked for earlier never replaces a newer one. */
  private shown = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.gone = true;
      clearTimeout(this.timer);
    });
    void this.load();
  }

  protected show(view: ListsView) {
    if (this.gone) return;
    this.shown++;
    this.view.set(view);
    this.error.set('');
    this.lookAgain(view);
  }

  private lookAgain(view: ListsView | null) {
    clearTimeout(this.timer);
    if (this.gone || !view?.lists.some((list) => list.state !== 'idle')) return;
    this.timer = setTimeout(() => void this.load(), LOOK_AGAIN_MS);
  }

  private async load() {
    const before = this.shown;
    try {
      const view = await this.api.get<ListsView>('settings/lists');
      if (before === this.shown) this.show(view);
    } catch (error) {
      if (before !== this.shown) return;
      this.error.set(error instanceof ApiError ? error.message : 'Could not load the lists');
      this.lookAgain(this.view());
    }
  }
}
