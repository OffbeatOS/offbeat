import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ListExclusion, ListExclusionRequest, ListExclusionsView } from '@offbeat/shared';
import { Api } from '../../core/api';
import { timeAgo } from '../../shared/format';
import { Icon } from '../../shared/icon/icon';
import { FindMusic, type FoundMusic } from '../lists/find-music';
import { listStyles } from '../lists/list-styles';
import { itemLink, itemName } from '../lists/list-text';
import { count, worker } from '../manage/manage-parts';
import { SettingsSection } from './settings-section';

const STEP = 100;

/** Settings, Lists, Never added (admins): what no list may add. */
@Component({
  selector: 'ob-list-exclusions-settings',
  imports: [RouterLink, Icon, FindMusic, SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    listStyles,
    `
      .back {
        align-self: flex-start;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 13px;
        font-weight: 500;
        color: var(--text-3);

        &:hover {
          color: var(--text);
        }
      }
    `,
  ],
  template: `
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Lists</a>
    <ob-settings-section heading="Never added" description="No list adds these. You can still add them yourself. An artist here covers all of their albums.">
      @if (view(); as v) {
        @if (v.exclusions.length) {
          <ul class="rows">
            @for (item of shown(); track item.mbid) {
              <li>
                <span class="what">
                  <a [routerLink]="itemLink(item)">{{ itemName(item) }}</a>
                  <span class="note">{{ item.reason === 'removed' ? 'Removed from the library' : 'Excluded' }} {{ timeAgo(item.at) }}</span>
                </span>
                <button class="btn btn-ghost btn-sm" type="button" [disabled]="work.busy()" [attr.aria-label]="'Allow ' + itemName(item)" (click)="allow(item)">Allow Again</button>
              </li>
            }
          </ul>
          @if (v.exclusions.length > shown().length) {
            <button class="btn btn-ghost btn-sm start" type="button" (click)="limit.set(limit() + step)">Show More</button>
          }
        } @else {
          <p class="note">Nothing here yet. What you remove from your library shows up here by itself.</p>
        }
        @if (v.blockedInDiscover) {
          <p class="note">Lists also leave out {{ count(v.blockedInDiscover, 'artist') }} blocked in Discover.</p>
        }
        @if (adding()) {
          <ob-find-music label="Artist or album" action="Never Add" [busy]="work.busy()" (picked)="exclude($event)" />
          <button class="btn btn-ghost btn-sm start" type="button" (click)="adding.set(false)">Done</button>
        } @else {
          <button class="btn btn-outline btn-sm start" type="button" (click)="adding.set(true)">Exclude an Artist or Album</button>
        }
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class ListExclusionsSettings {
  private readonly api = inject(Api);
  protected readonly view = signal<ListExclusionsView | null>(null);
  protected readonly adding = signal(false);
  protected readonly step = STEP;
  protected readonly limit = signal(STEP);
  protected readonly shown = computed(() => this.view()?.exclusions.slice(0, this.limit()) ?? []);
  protected readonly work = worker();
  protected readonly count = count;
  protected readonly itemName = itemName;
  protected readonly itemLink = itemLink;
  protected readonly timeAgo = (iso: string) => timeAgo(iso);

  constructor() {
    void this.act(() => this.api.get<ListExclusionsView>('settings/lists/exclusions'));
  }

  protected allow(item: ListExclusion) {
    return this.act(() => this.api.delete<ListExclusionsView>(`settings/lists/exclusions/${item.mbid}`));
  }

  protected exclude({ kind, mbid, name, artistName }: FoundMusic) {
    const body: ListExclusionRequest = { kind, mbid, name, artistName };
    return this.act(() => this.api.post<ListExclusionsView>('settings/lists/exclusions', body));
  }

  private act(request: () => Promise<ListExclusionsView>) {
    return this.work.run(async () => this.view.set(await request()));
  }
}
