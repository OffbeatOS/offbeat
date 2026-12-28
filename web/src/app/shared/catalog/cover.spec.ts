import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { Cover } from './cover';

describe('Cover', () => {
  afterEach(() => vi.useRealTimers());

  it('asks again for a cover that was not there yet, and starts over for another album', () => {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(Cover);
    const image = () => (fixture.nativeElement as HTMLElement).querySelector('img');
    const show = (src: string) => {
      fixture.componentRef.setInput('src', src);
      fixture.detectChanges();
    };
    const fail = () => {
      image()!.dispatchEvent(new Event('error'));
      fixture.detectChanges();
    };
    show('a');
    fail();
    expect(image()).toBeNull();
    vi.advanceTimersByTime(4000);
    fixture.detectChanges();
    expect(image()!.getAttribute('src')).toBe('a?retry=1');
    fail();
    show('b?u=1');
    expect(image()!.getAttribute('src')).toBe('b?u=1');
    vi.advanceTimersByTime(60_000);
    fixture.detectChanges();
    expect(image()!.getAttribute('src')).toBe('b?u=1');
  });
});
