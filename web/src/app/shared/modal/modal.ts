import { CdkTrapFocus } from '@angular/cdk/a11y';
import { Overlay, type OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { ChangeDetectionStrategy, Component, DestroyRef, type TemplateRef, ViewContainerRef, inject, input, viewChild } from '@angular/core';
import { Icon } from '../icon/icon';

let count = 0;

/**
 * A panel over the page, for a task that belongs to it. Closes with its button, Escape, or a
 * click beside it, and the focus then returns to where it was. Fills the screen on phones.
 * Buttons marked `modal-actions` go in the header.
 */
@Component({
  selector: 'ob-modal',
  imports: [CdkTrapFocus, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './modal.scss',
  template: `
    <ng-template #panel>
      <div class="panel" role="dialog" aria-modal="true" tabindex="-1" cdkTrapFocus [cdkTrapFocusAutoCapture]="true" [attr.aria-labelledby]="titleId">
        <header>
          <div class="text">
            <h2 [id]="titleId">{{ heading() }}</h2>
            @if (sub()) {
              <p class="sub">{{ sub() }}</p>
            }
          </div>
          <div class="actions">
            <ng-content select="[modal-actions]" />
            <button class="close" type="button" aria-label="Close" (click)="close()"><ob-icon name="close" [size]="18" [strokeWidth]="2" /></button>
          </div>
        </header>
        <div class="body"><ng-content /></div>
      </div>
    </ng-template>
  `,
})
export class Modal {
  readonly heading = input.required<string>();
  readonly sub = input('');

  private readonly overlay = inject(Overlay);
  private readonly container = inject(ViewContainerRef);
  private readonly panel = viewChild.required<TemplateRef<unknown>>('panel');
  protected readonly titleId = `ob-modal-${++count}`;
  private ref: OverlayRef | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.close());
  }

  open() {
    if (this.ref) return;
    const ref = this.overlay.create({
      hasBackdrop: true,
      backdropClass: 'ob-modal-backdrop',
      positionStrategy: this.overlay.position().global().centerHorizontally().centerVertically(),
      scrollStrategy: this.overlay.scrollStrategies.block(),
      // Going to another page leaves this one's task behind.
      disposeOnNavigation: true,
    });
    this.ref = ref;
    ref.backdropClick().subscribe(() => this.close());
    ref.keydownEvents().subscribe((event) => {
      if (event.key === 'Escape') this.close();
    });
    ref.detachments().subscribe(() => (this.ref = null));
    ref.attach(new TemplatePortal(this.panel(), this.container));
  }

  close() {
    this.ref?.dispose();
    this.ref = null;
  }
}
