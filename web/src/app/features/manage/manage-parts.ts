import { signal } from '@angular/core';
import { ApiError } from '../../core/api';

/** Look shared by the panels for managing artists and albums. */
export const manageStyles = `
  :host {
    display: flex;
    flex-direction: column;
    gap: 14px;
    max-width: 900px;
  }

  h2 {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  h3 {
    font-size: 15px;
    font-weight: 600;
  }

  .note {
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-3);
    overflow-wrap: anywhere;
  }

  .error {
    font-size: 13px;
    line-height: 1.45;
    color: var(--status-failed);
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  .panel {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 18px;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-card);
    background: var(--surface);
  }

  .choice {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: 14px;
    line-height: 1.45;
  }

  .choice input {
    flex: none;
    width: 18px;
    height: 18px;
    margin: 1px 0 0;
    accent-color: var(--accent);
  }

  .choice span span {
    display: block;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .rows li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--divider);
    font-size: 14px;
  }

  .about {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .path {
    font-size: 13px;
    line-height: 1.45;
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
`;

/** One thing at a time, with what went wrong. Call from a field initializer. */
export function worker() {
  const busy = signal(false);
  const error = signal('');
  return {
    busy: busy.asReadonly(),
    error,
    /** Answers whether it went well. */
    async run(work: () => Promise<void>): Promise<boolean> {
      if (busy()) return false;
      busy.set(true);
      error.set('');
      try {
        await work();
        return true;
      } catch (e) {
        error.set(e instanceof ApiError ? e.message : 'Something went wrong. Reload the page and try again.');
        return false;
      } finally {
        busy.set(false);
      }
    },
  };
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
