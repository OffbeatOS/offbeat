import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { SabnzbdSettingsRequest, SabnzbdSettingsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';
import { FormField } from '../../shared/form-field/form-field';
import { Icon } from '../../shared/icon/icon';
import { SettingsSection } from './settings-section';

/** Connect, change, or disconnect SABnzbd. The saved key never comes back to the browser. */
@Component({
  selector: 'ob-sabnzbd-settings',
  imports: [RouterLink, ReactiveFormsModule, FormField, Icon, SettingsSection],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .back {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-bottom: 16px;
      font-size: 13px;
      font-weight: 500;
      color: var(--text-3);

      &:hover {
        color: var(--text);
      }
    }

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
    <a class="back" routerLink=".."><ob-icon name="chevron-left" [size]="16" />Integrations</a>
    <ob-settings-section
      heading="SABnzbd"
      description="Downloads from Usenet. Connect Prowlarr too, then open an album, choose Find Releases, and pick one to download."
    >
      @if (loaded()) {
        <form [formGroup]="form" (ngSubmit)="save()" novalidate>
          @if (current()?.configured) {
            <span class="connected" role="status">
              <ob-icon name="check" [size]="14" [strokeWidth]="2.6" />Connected, key ending in {{ current()!.keyEnding }}
            </span>
          }
          <ob-field label="SABnzbd URL" hint="The address Offbeat can reach, for example http://sabnzbd:8080">
            <input class="input" formControlName="url" autocomplete="off" spellcheck="false" placeholder="http://sabnzbd:8080" />
          </ob-field>
          <ob-field label="API Key" hint="Found in SABnzbd under Config, General. Use the API Key, not the NZB Key">
            <input
              class="input"
              type="password"
              formControlName="apiKey"
              autocomplete="off"
              spellcheck="false"
              [placeholder]="current()?.configured ? 'Leave empty to keep the saved key' : ''"
            />
          </ob-field>
          <ob-field
            label="Category"
            hint="Use the category Lidarr uses, usually music. Lidarr watches it, and imports what Offbeat downloads for artists in your library"
          >
            <input class="input" formControlName="category" autocomplete="off" spellcheck="false" />
          </ob-field>
          @if (error()) {
            <p class="error" role="alert">{{ error() }}</p>
          }
          <div class="actions">
            <button class="btn btn-primary" type="submit" [disabled]="!!busy() || form.invalid">
              {{ busy() === 'save' ? 'Checking' : 'Save' }}
            </button>
            @if (current()?.configured) {
              <button class="btn btn-ghost" type="button" [disabled]="!!busy()" (click)="disconnect()">
                {{ busy() === 'disconnect' ? 'Disconnecting' : 'Disconnect' }}
              </button>
            }
          </div>
        </form>
      } @else if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
    </ob-settings-section>
  `,
})
export class SabnzbdSettings implements OnInit {
  private readonly api = inject(Api);
  protected readonly current = signal<SabnzbdSettingsView | null>(null);
  protected readonly loaded = signal(false);
  protected readonly busy = signal<'save' | 'disconnect' | null>(null);
  protected readonly error = signal('');
  protected readonly form = inject(FormBuilder).nonNullable.group({
    url: ['', Validators.required],
    apiKey: [''],
    category: ['music', Validators.required],
  });

  async ngOnInit() {
    try {
      this.show(await this.api.get<SabnzbdSettingsView>('settings/sabnzbd'));
      this.loaded.set(true);
    } catch (error) {
      this.error.set(error instanceof ApiError ? error.message : 'Could not load SABnzbd settings');
    }
  }

  protected async save() {
    if (this.form.invalid) return;
    const { url, apiKey, category } = this.form.getRawValue();
    const body: SabnzbdSettingsRequest = {
      url: url.trim(),
      category: category.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    };
    await this.run('save', async () => {
      this.show(await this.api.put<SabnzbdSettingsView>('settings/sabnzbd', body));
    });
  }

  protected async disconnect() {
    await this.run('disconnect', async () => {
      this.show(await this.api.delete<SabnzbdSettingsView>('settings/sabnzbd'));
    });
  }

  private show(view: SabnzbdSettingsView) {
    this.current.set(view);
    this.form.reset({ url: view.url ?? '', apiKey: '', category: view.category ?? 'music' });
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
