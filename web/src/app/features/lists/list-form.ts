import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import type { ListPreview, ListPreviewItem, ListPreviewRequest, ListRequest, ListSource, ListView, ListsView, QualityProfile } from '@offbeat/shared';
import { Api } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Toggle } from '../../shared/toggle/toggle';
import { count, worker } from '../manage/manage-parts';
import { listStyles } from './list-styles';
import { MODES, MONITOR, PERIODS, SOURCES, type SourceKind, describeSource, itemName } from './list-text';

const STATE: Record<ListPreviewItem['state'], string> = {
  new: 'Later',
  'in-library': 'In your library',
  excluded: 'Never added',
  'not-found': 'Not found for certain',
  unchecked: 'Not looked up yet',
};

/** Adds an import list, or changes one, with a preview of what it would add. */
@Component({
  selector: 'ob-list-form',
  imports: [ReactiveFormsModule, FormField, Toggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    listStyles,
    `
      form {
        display: flex;
        flex-direction: column;
        gap: 20px;
        max-width: 640px;
      }

      .pair {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
        gap: 20px;
      }

      textarea.input {
        height: 160px;
        padding: 12px 14px;
        resize: vertical;
        line-height: 1.5;
      }

      .preview {
        max-height: 360px;
        overflow-y: auto;
      }

      .preview li {
        justify-content: space-between;
        flex-wrap: nowrap;
        padding: 9px 0;
      }

      .preview .what {
        flex: 1 1 auto;
      }

      .state {
        flex-shrink: 0;
        font-size: 13px;
        color: var(--text-3);
      }

      .state.first {
        color: var(--text);
        font-weight: 600;
      }
    `,
  ],
  template: `
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      <ob-field label="Source">
        <span class="select">
          <select class="input" formControlName="kind">
            @for (source of sources; track source.kind) {
              <option [value]="source.kind">{{ source.label }}</option>
            }
          </select>
        </span>
      </ob-field>
      @if (needsLastfm()) {
        <p class="error">Connect Last.fm in Settings, Integrations first.</p>
      }

      @switch (kind()) {
        @case ('lastfm-tag') {
          <ob-field label="Tag" hint="For example shoegaze">
            <input class="input" formControlName="value" autocomplete="off" maxlength="100" />
          </ob-field>
        }
        @case ('listenbrainz-playlist') {
          <ob-field label="Playlist" hint="The address of a public playlist on ListenBrainz">
            <input class="input" formControlName="value" autocomplete="off" spellcheck="false" />
          </ob-field>
        }
        @case ('musicbrainz-collection') {
          <ob-field label="Collection" hint="The address of a public collection of artists, albums, or releases on MusicBrainz">
            <input class="input" formControlName="value" autocomplete="off" spellcheck="false" />
          </ob-field>
        }
        @case ('musicbrainz-series') {
          <ob-field label="Series" hint="The address of a series on MusicBrainz, for example a book of albums to hear">
            <input class="input" formControlName="value" autocomplete="off" spellcheck="false" />
          </ob-field>
        }
        @case ('address') {
          <ob-field label="Address" [hint]="savedHost() ? 'Leave empty to keep the saved address at ' + savedHost() : 'Text with one name on a line, or JSON. Offbeat has to be able to reach it.'">
            <input class="input" formControlName="value" autocomplete="off" spellcheck="false" />
          </ob-field>
        }
        @case ('text') {
          <ob-field label="List" [hint]="'One on a line: ' + (items() === 'albums' ? 'Artist - Album' : 'an artist') + ', a MusicBrainz id, or the address of a MusicBrainz page.'">
            <textarea class="input" formControlName="value" spellcheck="false"></textarea>
          </ob-field>
        }
        @case ('lastfm-user') {
          <ob-field label="Last.fm username"><input class="input" formControlName="value" autocomplete="off" maxlength="100" /></ob-field>
        }
        @case ('listenbrainz-user') {
          <ob-field label="ListenBrainz username"><input class="input" formControlName="value" autocomplete="off" maxlength="100" /></ob-field>
        }
      }

      @if (hasItems()) {
        <div class="pair">
          <ob-field label="Take">
            <span class="select">
              <select class="input" formControlName="items">
                <option value="artists">{{ isUser() ? 'Top artists' : 'Artists' }}</option>
                <option value="albums">{{ isUser() ? 'Top albums' : 'Albums' }}</option>
                @if (kind() === 'lastfm-user') {
                  <option value="loved">Artists of loved tracks</option>
                }
              </select>
            </span>
          </ob-field>
          @if (isUser() && items() !== 'loved') {
            <ob-field label="From">
              <span class="select">
                <select class="input" formControlName="period">
                  @for (period of periods; track period.value) {
                    <option [value]="period.value">{{ period.label }}</option>
                  }
                </select>
              </span>
            </ob-field>
          }
        </div>
      }

      <ob-field label="Name" hint="Leave empty to name it after its source">
        <input class="input" formControlName="name" autocomplete="off" maxlength="60" />
      </ob-field>

      <div class="pair">
        <ob-field label="What to do">
          <span class="select">
            <select class="input" formControlName="mode">
              @for (mode of modes; track mode.value) {
                <option [value]="mode.value">{{ mode.label }}</option>
              }
            </select>
          </span>
        </ob-field>
        @if (mode() !== 'add') {
          <ob-field label="Monitor, of each artist" hint="A single album on a list is monitored by itself">
            <span class="select">
              <select class="input" formControlName="monitorAlbums">
                @for (choice of monitor; track choice.value) {
                  <option [value]="choice.value">{{ choice.label }}</option>
                }
              </select>
            </span>
          </ob-field>
        }
      </div>

      <div class="pair">
        <ob-field label="At most, each time" [hint]="'1 to 50. The rest of the list waits for the next time.'">
          <input class="input" type="number" min="1" max="50" formControlName="maxPerRun" />
        </ob-field>
        <ob-field label="Check it">
          <span class="select">
            <select class="input" formControlName="every">
              <option value="day">Every day</option>
              <option value="week">Every week</option>
            </select>
          </span>
        </ob-field>
      </div>

      @if (profiles().length || folders().length > 1) {
        <div class="pair">
          @if (profiles().length) {
            <ob-field label="Quality profile">
              <span class="select">
                <select class="input" formControlName="profileId">
                  <option value="">As in Settings, Library</option>
                  @for (profile of profiles(); track profile.id) {
                    <option [value]="profile.id">{{ profile.name }}</option>
                  }
                </select>
              </span>
            </ob-field>
          }
          @if (folders().length > 1) {
            <ob-field label="Music folder">
              <span class="select">
                <select class="input" formControlName="rootFolderId">
                  <option value="">Offbeat chooses</option>
                  @for (folder of folders(); track folder.id) {
                    <option [value]="folder.id">{{ folder.path }}</option>
                  }
                </select>
              </span>
            </ob-field>
          }
        </div>
      }

      @if (mode() !== 'add') {
        <ob-toggle formControlName="search" label="Search for what it adds" hint="Albums wait in line and are searched one at a time, so your indexers' limits last." />
      }

      @if (preview(); as p) {
        <section class="part" aria-label="Preview">
          <p class="note" role="status">{{ summary(p) }}</p>
          @if (p.items.length) {
            <ul class="rows preview" tabindex="0" aria-label="What is on the list">
              @for (item of p.items; track $index) {
                <li>
                  <span class="what">{{ itemName(item) }}</span>
                  <span class="state" [class.first]="item.first">{{ stateOf(item) }}</span>
                </li>
              }
            </ul>
          }
        </section>
      }
      @if (work.error()) {
        <p class="error" role="alert">{{ work.error() }}</p>
      }
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="submit" [disabled]="work.busy() || !ready()">{{ doing() === 'save' ? 'Saving' : list() ? 'Save' : 'Add List' }}</button>
        <button class="btn btn-outline btn-sm" type="button" [disabled]="work.busy() || !ready()" (click)="look()">{{ doing() === 'look' ? 'Reading the list' : 'Preview' }}</button>
        <button class="btn btn-ghost btn-sm" type="button" [disabled]="doing() === 'save'" (click)="cancelled.emit()">Cancel</button>
      </div>
    </form>
  `,
})
export class ListForm implements OnInit {
  private readonly api = inject(Api);
  /** The one to change; none to add one. */
  readonly list = input<ListView | null>(null);
  readonly folders = input<ListsView['rootFolders']>([]);
  readonly lastfm = input(false);
  readonly saved = output<ListsView>();
  readonly cancelled = output();

  protected readonly sources = SOURCES;
  protected readonly periods = PERIODS;
  protected readonly modes = MODES;
  protected readonly monitor = MONITOR;
  protected readonly itemName = itemName;
  protected readonly profiles = signal<QualityProfile[]>([]);
  protected readonly preview = signal<ListPreview | null>(null);
  protected readonly doing = signal<'save' | 'look' | null>(null);
  protected readonly work = worker();

  protected readonly form = inject(FormBuilder).nonNullable.group({
    kind: 'text' as SourceKind,
    /** The username, tag, address, or text, whichever the source needs. */
    value: '',
    items: 'artists' as 'artists' | 'albums' | 'loved',
    period: 'all' as 'week' | 'month' | 'year' | 'all',
    name: '',
    mode: 'monitor' as ListRequest['mode'],
    monitorAlbums: 'latest' as ListRequest['monitorAlbums'],
    profileId: '',
    rootFolderId: '',
    search: true,
    maxPerRun: [5, [Validators.required, Validators.min(1), Validators.max(50), Validators.pattern(/^\d+$/)]],
    every: 'day' as ListRequest['every'],
  });
  private readonly value = toSignal(this.form.valueChanges, { initialValue: this.form.getRawValue() });
  protected readonly kind = computed(() => this.value().kind ?? 'text');
  protected readonly items = computed(() => this.value().items ?? 'artists');
  protected readonly mode = computed(() => this.value().mode ?? 'monitor');
  protected readonly isUser = computed(() => this.kind() === 'lastfm-user' || this.kind() === 'listenbrainz-user');
  protected readonly hasItems = computed(() => !['lastfm-chart', 'musicbrainz-collection', 'musicbrainz-series'].includes(this.kind()));
  protected readonly needsLastfm = computed(() => this.kind().startsWith('lastfm') && !this.lastfm());
  /** Where the address in use is, which itself is never shown again. */
  protected readonly savedHost = computed(() => {
    const source = this.list()?.source;
    return source?.kind === 'address' && this.kind() === 'address' ? source.host : '';
  });
  protected readonly ready = computed(() => {
    const { value } = this.value();
    const max = Number(this.value().maxPerRun);
    return !this.needsLastfm() && Number.isInteger(max) && max >= 1 && max <= 50 && (this.kind() === 'lastfm-chart' || !!value?.trim() || !!this.savedHost());
  });

  constructor() {
    // Another source needs another value, and a preview only says something about what it was made of.
    let { kind } = this.form.getRawValue();
    this.form.valueChanges.subscribe((now) => {
      this.preview.set(null);
      if (now.kind === kind) return;
      kind = now.kind!;
      this.form.patchValue({ value: '', ...(kind !== 'lastfm-user' && now.items === 'loved' ? { items: 'artists' as const } : {}) });
    });
  }

  async ngOnInit() {
    const list = this.list();
    if (list) {
      const { source, name, mode, monitorAlbums, profileId, rootFolderId, search, maxPerRun, every } = list;
      const options = { name, mode, monitorAlbums, search, maxPerRun, every, profileId: String(profileId ?? ''), rootFolderId: String(rootFolderId ?? '') };
      this.form.patchValue({ kind: source.kind });
      this.form.patchValue({ ...options, value: valueOf(source), ...('items' in source ? { items: source.items } : {}), ...('period' in source ? { period: source.period } : {}) });
    }
    // The form works without them.
    this.profiles.set(await this.api.get<QualityProfile[]>('profiles').catch(() => []));
  }

  protected summary({ total, items }: ListPreview): string {
    if (!total) return 'The list is empty.';
    const first = items.filter((item) => item.first).length;
    const shown = items.length < total ? ` These are the first ${items.length}.` : '';
    const does = this.mode() === 'suggest' ? 'suggests' : 'adds';
    return `${count(total, 'entry', 'entries')} on the list. ${first ? `The first check ${does} ${first}.` : `The first check ${does} none of these.`}${shown}`;
  }

  protected stateOf(item: ListPreviewItem): string {
    if (item.first) return this.mode() === 'suggest' ? 'Suggested first' : 'Added first';
    return STATE[item.state];
  }

  protected look() {
    return this.run('look', async () => {
      const id = this.list()?.id;
      const body: ListPreviewRequest = { ...(id ? { id } : {}), source: this.source(), maxPerRun: Number(this.form.getRawValue().maxPerRun) };
      this.preview.set(await this.api.post<ListPreview>('settings/lists/preview', body));
    });
  }

  protected save() {
    return this.run('save', async () => {
      const { name, mode, monitorAlbums, profileId, rootFolderId, search, maxPerRun, every } = this.form.getRawValue();
      const list = this.list();
      const source = this.source();
      const body: ListRequest = {
        name: name.trim() || this.nameFor(source),
        enabled: list?.enabled ?? true,
        mode,
        monitorAlbums,
        profileId: Number(profileId) || null,
        rootFolderId: Number(rootFolderId) || null,
        search,
        maxPerRun: Number(maxPerRun),
        every,
        source,
      };
      this.saved.emit(list ? await this.api.put<ListsView>(`settings/lists/${list.id}`, body) : await this.api.post<ListsView>('settings/lists', body));
    });
  }

  private nameFor(source: ListSource): string {
    if (source.kind !== 'address') return describeSource(source).slice(0, 60);
    return URL.canParse(source.url ?? '') ? new URL(source.url!).host.slice(0, 60) : this.savedHost() || 'Plain list';
  }

  private source(): ListSource {
    const { kind, value: typed, items: chosen, period } = this.form.getRawValue();
    const value = typed.trim();
    const items = chosen === 'loved' ? 'artists' : chosen;
    switch (kind) {
      case 'lastfm-user':
        return { kind, username: value, items: chosen, period };
      case 'listenbrainz-user':
        return { kind, username: value, items, period };
      case 'lastfm-tag':
        return { kind, tag: value, items };
      case 'lastfm-chart':
        return { kind };
      case 'listenbrainz-playlist':
        return { kind, playlist: value, items };
      case 'musicbrainz-collection':
        return { kind, collection: value };
      case 'musicbrainz-series':
        return { kind, series: value };
      case 'address':
        return { kind, items, ...(value ? { url: value } : {}) };
      case 'text':
        return { kind, text: value, items };
    }
  }

  private async run(what: 'save' | 'look', action: () => Promise<void>) {
    if (!this.ready() || this.work.busy()) return;
    this.doing.set(what);
    await this.work.run(action);
    this.doing.set(null);
  }
}

function valueOf(source: ListView['source']): string {
  switch (source.kind) {
    case 'lastfm-user':
    case 'listenbrainz-user':
      return source.username;
    case 'lastfm-tag':
      return source.tag;
    case 'listenbrainz-playlist':
      return source.playlist;
    case 'musicbrainz-collection':
      return source.collection;
    case 'musicbrainz-series':
      return source.series;
    case 'text':
      return source.text;
    default:
      return '';
  }
}
