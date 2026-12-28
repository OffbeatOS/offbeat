import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, linkedSignal } from '@angular/core';

/** A cover can take long to arrive the first time anyone asks for it, so a missing one is asked for again after these. */
const RETRY_AFTER_MS = [4000, 15_000, 45_000];

/**
 * Square album art (album mockups): the image when there is one, otherwise a
 * quiet placeholder with the ring from the mockup. Loads lazily.
 */
@Component({
  selector: 'ob-cover',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[style.border-radius]': 'radius()' },
  styles: `
    :host {
      position: relative;
      display: block;
      aspect-ratio: 1;
      overflow: hidden;
      background: var(--surface-2);
    }

    .ring {
      position: absolute;
      width: 70%;
      height: 70%;
      left: 15%;
      top: 15%;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }

    img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      opacity: 0;
      transition: opacity 160ms ease;

      &.loaded {
        opacity: 1;
      }
    }
  `,
  template: `
    <span class="ring" aria-hidden="true"></span>
    @if (address(); as url) {
      <img
        [src]="url"
        alt=""
        loading="lazy"
        decoding="async"
        [class.loaded]="loaded()"
        (load)="loaded.set(true)"
        (error)="retry()"
      />
    }
  `,
})
export class Cover {
  readonly src = input<string | null>(null);
  readonly radius = input('8px');
  protected readonly loaded = linkedSignal({ source: this.src, computation: () => false });
  /** How often it was asked for before, and whether it is waiting to be asked for again. */
  private readonly tries = linkedSignal({ source: this.src, computation: () => ({ failed: 0, waiting: false }) });
  protected readonly address = computed(() => {
    const src = this.src();
    const { failed, waiting } = this.tries();
    if (!src || waiting) return null;
    return failed ? `${src}${src.includes('?') ? '&' : '?'}retry=${failed}` : src;
  });
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  protected retry() {
    const { failed } = this.tries();
    const src = this.src();
    this.tries.set({ failed: failed + 1, waiting: true });
    const wait = RETRY_AFTER_MS[failed];
    clearTimeout(this.timer);
    if (wait === undefined) return;
    this.timer = setTimeout(() => {
      if (this.src() === src) this.tries.set({ failed: failed + 1, waiting: false });
    }, wait);
  }
}
