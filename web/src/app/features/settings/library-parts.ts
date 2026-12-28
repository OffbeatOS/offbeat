import { inject, signal } from '@angular/core';
import type { LibrarySettingsRequest, LibrarySettingsView } from '@offbeat/shared';
import { Api, ApiError } from '../../core/api';

/** Layout shared by the parts of Settings, Library. */
export const libraryPartStyles = `
  :host {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .head {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  h3 {
    font-size: 17px;
    font-weight: 600;
  }

  .head p,
  .note {
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-3);
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 22px;
    max-width: 560px;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .saved {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    color: var(--text-2);
  }

  .error {
    font-size: 13px;
    line-height: 1.45;
    color: var(--status-failed);
  }

  .mono {
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 13px;
    overflow-wrap: anywhere;
  }
`;

/**
 * Saves one part of the library settings. Each part has its own Save, so a
 * mistake in one is shown next to it and never holds up the others. Call from
 * a component's field initializer.
 */
export function librarySaver(done: (view: LibrarySettingsView) => void) {
  const api = inject(Api);
  const busy = signal(false);
  const saved = signal(false);
  const error = signal('');
  return {
    busy: busy.asReadonly(),
    saved: saved.asReadonly(),
    error,
    /** Something was edited: the last result no longer describes what is shown. */
    touched() {
      saved.set(false);
      error.set('');
    },
    async put(body: LibrarySettingsRequest) {
      if (busy()) return;
      busy.set(true);
      saved.set(false);
      error.set('');
      try {
        done(await api.put<LibrarySettingsView>('settings/library', body));
        saved.set(true);
      } catch (e) {
        error.set(e instanceof ApiError ? e.message : 'Could not reach Offbeat');
      } finally {
        busy.set(false);
      }
    },
  };
}
