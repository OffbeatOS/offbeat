import { ChangeDetectionStrategy, Component, type OnInit, computed, inject, input, output, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import type { IndexerKind, IndexerRequest, IndexerTestRequest, IndexerTestResult, IndexerView, IndexersView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';

/** Numbers from "3010, 3040", or null when something else is in there. */
function categoriesFrom(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  return parts.length && parts.every((p) => /^\d{1,6}$/.test(p)) ? parts.map(Number) : null;
}

/** Adds an indexer, or changes one. It is checked with the indexer when saved. */
@Component({
  selector: 'ob-indexer-form',
  imports: [ReactiveFormsModule, FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    form {
      display: flex;
      flex-direction: column;
      gap: 20px;
      max-width: 560px;
    }

    .pair {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
      gap: 20px;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .result {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-2);

      ob-icon {
        margin-top: 3px;
      }
    }

    .error {
      font-size: 13px;
      line-height: 1.4;
      color: var(--status-failed);
      overflow-wrap: anywhere;
    }
  `,
  template: `
    <form [formGroup]="form" (ngSubmit)="save()" novalidate>
      @if (!indexer()) {
        <ob-field label="Type" hint="Newznab is for Usenet, Torznab for torrents. Jackett and Prowlarr have a Torznab address for each torrent site">
          <span class="select">
            <select class="input" formControlName="kind">
              <option value="newznab">Newznab (Usenet)</option>
              <option value="torznab">Torznab (torrents)</option>
            </select>
          </span>
        </ob-field>
      }
      <ob-field label="Name">
        <input class="input" formControlName="name" autocomplete="off" maxlength="60" />
      </ob-field>
      <ob-field label="URL" [hint]="torrents() ? TORZNAB_URL : 'The address of its Newznab API, for example https://api.indexer.example'">
        <input class="input" formControlName="url" autocomplete="off" spellcheck="false" />
      </ob-field>
      <ob-field label="API Key" [hint]="torrents() ? 'The key of Jackett or Prowlarr. Leave empty if the address needs none' : 'Usually on your profile page at the indexer'">
        <input
          class="input"
          type="password"
          formControlName="apiKey"
          autocomplete="off"
          spellcheck="false"
          [placeholder]="indexer()?.keyEnding ? 'Leave empty to keep the saved key' : ''"
        />
      </ob-field>
      <div class="pair">
        <ob-field label="Music categories" hint="3000 is all music, 3010 MP3, 3040 lossless. Separate several with commas.">
          <input class="input" formControlName="categories" autocomplete="off" inputmode="numeric" />
        </ob-field>
        <ob-field label="Priority" hint="1 to 50. When several have the same post, the lowest number is used. Prowlarr counts as 25.">
          <input class="input" type="number" min="1" max="50" formControlName="priority" />
        </ob-field>
      </div>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      } @else if (tested(); as result) {
        <p class="result" role="status"><ob-icon name="check" [size]="14" [strokeWidth]="2.6" /><span>{{ describe(result) }}</span></p>
      }
      <div class="actions">
        <button class="btn btn-primary btn-sm" type="submit" [disabled]="!!busy() || form.invalid">
          {{ busy() === 'save' ? 'Checking' : indexer() ? 'Save' : 'Add Indexer' }}
        </button>
        <button class="btn btn-outline btn-sm" type="button" [disabled]="!!busy() || form.invalid" (click)="test()">
          {{ busy() === 'test' ? 'Testing' : 'Test' }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" [disabled]="busy() === 'save'" (click)="cancelled.emit()">Cancel</button>
      </div>
    </form>
  `,
})
export class IndexerForm implements OnInit {
  private readonly api = inject(Api);
  /** The one to change; none to add one. */
  readonly indexer = input<IndexerView | null>(null);
  readonly saved = output<IndexersView>();
  readonly cancelled = output();

  protected readonly busy = signal<'save' | 'test' | null>(null);
  protected readonly error = signal('');
  protected readonly tested = signal<IndexerTestResult | null>(null);
  protected readonly TORZNAB_URL = 'Its Torznab feed, for example http://jackett:9117/api/v2.0/indexers/name/results/torznab or http://prowlarr:9696/1';
  protected readonly form = inject(FormBuilder).nonNullable.group({
    kind: ['newznab' as IndexerKind],
    name: ['', Validators.required],
    url: ['', Validators.required],
    apiKey: [''],
    categories: ['3000', Validators.required],
    priority: [25, [Validators.required, Validators.min(1), Validators.max(50)]],
  });

  private readonly kind = toSignal(this.form.controls.kind.valueChanges, { initialValue: 'newznab' as IndexerKind });
  protected readonly torrents = computed(() => (this.indexer()?.kind ?? this.kind()) === 'torznab');

  ngOnInit() {
    const indexer = this.indexer();
    if (!indexer) return;
    const { kind, name, url, categories, priority } = indexer;
    this.form.reset({ kind, name, url, apiKey: '', categories: categories.join(', '), priority });
  }

  protected describe({ hasPosts, categories }: IndexerTestResult): string {
    const works = hasPosts ? 'It works.' : 'The key works, but there are no posts in these categories.';
    return categories.length ? `${works} Its music categories: ${categories.map((c) => `${c.name} ${c.id}`).join(', ')}.` : works;
  }

  protected save() {
    return this.run('save', async (body) => {
      const id = this.indexer()?.id;
      this.saved.emit(id ? await this.api.put<IndexersView>(`settings/indexers/${id}`, body) : await this.api.post<IndexersView>('settings/indexers', body));
    });
  }

  protected test() {
    return this.run('test', async (body) => {
      const id = this.indexer()?.id;
      const request: IndexerTestRequest = { ...body, ...(id ? { id } : {}) };
      this.tested.set(await this.api.post<IndexerTestResult>('settings/indexers/test', request));
    });
  }

  private async run(kind: 'save' | 'test', action: (body: IndexerRequest) => Promise<void>) {
    if (this.form.invalid || this.busy()) return;
    const { kind: type, name, url, apiKey, categories: text, priority } = this.form.getRawValue();
    this.error.set('');
    this.tested.set(null);
    const categories = categoriesFrom(text);
    if (!categories) {
      this.error.set('Enter the categories as numbers, for example 3000');
      return;
    }
    this.busy.set(kind);
    try {
      await action({
        ...(this.indexer() ? {} : { kind: type }),
        name: name.trim(),
        url: url.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        categories,
        priority,
        enabled: this.indexer()?.enabled ?? true,
      });
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(null);
    }
  }
}
