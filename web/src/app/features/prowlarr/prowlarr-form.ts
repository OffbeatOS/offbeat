import { ChangeDetectionStrategy, Component, type OnInit, inject, input, output, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import type { ProwlarrSaved, ProwlarrSettingsRequest, ProwlarrSettingsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';

/**
 * Prowlarr's address and key, checked with Prowlarr when saved. Used by the setup
 * wizard and by Settings. The saved key never comes back to the browser.
 */
@Component({
  selector: 'ob-prowlarr-form',
  imports: [ReactiveFormsModule, FormField, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    form {
      display: flex;
      flex-direction: column;
      gap: 20px;
      max-width: 560px;
    }

    .connected {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 500;
      color: var(--text-2);
    }

    .indexers {
      font-size: 13px;
      line-height: 1.5;
      color: var(--text-3);
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
    }

    .error {
      font-size: 13px;
      line-height: 1.4;
      color: var(--status-failed);
    }
  `,
  template: `
    @if (loaded()) {
      <form [formGroup]="form" (ngSubmit)="save()" novalidate>
        @if (current()?.configured) {
          <span class="connected" role="status">
            <ob-icon name="check" [size]="14" [strokeWidth]="2.6" />Connected, key ending in {{ current()!.keyEnding }}
          </span>
        }
        @if (indexers(); as names) {
          <p class="indexers">
            @if (names.length) {
              Searches {{ names.length }} {{ names.length === 1 ? 'indexer' : 'indexers' }}: {{ names.join(', ') }}
            } @else {
              Connected, but Prowlarr has no enabled indexers. Add one there first.
            }
          </p>
        }
        <ob-field label="Prowlarr URL" hint="The address Offbeat can reach, for example http://prowlarr:9696">
          <input class="input" formControlName="url" autocomplete="off" spellcheck="false" placeholder="http://prowlarr:9696" />
        </ob-field>
        <ob-field label="API Key" hint="Found in Prowlarr under Settings, General">
          <input
            class="input"
            type="password"
            formControlName="apiKey"
            autocomplete="off"
            spellcheck="false"
            [placeholder]="current()?.configured ? 'Leave empty to keep the saved key' : ''"
          />
        </ob-field>
        @if (error()) {
          <p class="error" role="alert">{{ error() }}</p>
        }
        <div class="actions">
          <button class="btn" [class]="quiet() ? 'btn-outline' : 'btn-primary'" type="submit" [disabled]="!!busy() || form.invalid">
            {{ busy() === 'save' ? 'Checking' : submitLabel() }}
          </button>
          @if (current()?.configured && allowDisconnect()) {
            <button class="btn btn-ghost" type="button" [disabled]="!!busy()" (click)="disconnect()">
              {{ busy() === 'disconnect' ? 'Disconnecting' : 'Disconnect' }}
            </button>
          }
        </div>
      </form>
    } @else if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }
  `,
})
export class ProwlarrForm implements OnInit {
  private readonly api = inject(Api);
  readonly submitLabel = input('Save');
  readonly allowDisconnect = input(true);
  /** Outlined Save, for pages whose main button is another one. */
  readonly quiet = input(false);
  /** The connection as it now stands: once loaded, and after each change. */
  readonly changed = output<ProwlarrSettingsView>();
  protected readonly current = signal<ProwlarrSettingsView | null>(null);
  /** Known right after saving, when Prowlarr was just asked. */
  protected readonly indexers = signal<string[] | null>(null);
  protected readonly loaded = signal(false);
  protected readonly busy = signal<'save' | 'disconnect' | null>(null);
  protected readonly error = signal('');
  protected readonly form = inject(FormBuilder).nonNullable.group({
    url: ['', Validators.required],
    apiKey: [''],
  });

  async ngOnInit() {
    try {
      this.show(await this.api.get<ProwlarrSettingsView>('settings/prowlarr'));
      this.loaded.set(true);
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load Prowlarr settings');
    }
  }

  protected async save() {
    if (this.form.invalid) return;
    const { url, apiKey } = this.form.getRawValue();
    const body: ProwlarrSettingsRequest = { url: url.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) };
    await this.run('save', async () => {
      const saved = await this.api.put<ProwlarrSaved>('settings/prowlarr', body);
      this.show(saved.settings);
      this.indexers.set(saved.indexers);
    });
  }

  protected async disconnect() {
    await this.run('disconnect', async () => {
      this.show(await this.api.delete<ProwlarrSettingsView>('settings/prowlarr'));
      this.indexers.set(null);
    });
  }

  private show(view: ProwlarrSettingsView) {
    this.current.set(view);
    this.changed.emit(view);
    this.form.reset({ url: view.url ?? '', apiKey: '' });
  }

  private async run(kind: 'save' | 'disconnect', action: () => Promise<void>) {
    this.busy.set(kind);
    this.error.set('');
    try {
      await action();
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not reach Offbeat');
    } finally {
      this.busy.set(null);
    }
  }
}
