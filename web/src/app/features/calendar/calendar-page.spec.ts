import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { CalendarRelease, CalendarResponse } from '@offbeat/shared';
import { ADMIN, signIn } from '../../testing/users';
import { CalendarPage } from './calendar-page';

const release = (mbid: string, releaseDate: string, extra: Partial<CalendarRelease> = {}): CalendarRelease => ({
  mbid,
  title: `Album ${mbid}`,
  type: 'Album',
  year: 2027,
  coverUrl: null,
  artistMbid: 'burial',
  artistName: 'Burial',
  status: { kind: 'requested' },
  releaseDate,
  monitored: true,
  out: false,
  ...extra,
});

async function render(calendar: CalendarResponse, path: string | null = null) {
  TestBed.configureTestingModule({ imports: [CalendarPage], providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()] });
  signIn(ADMIN);
  const fixture = TestBed.createComponent(CalendarPage);
  const http = TestBed.inject(HttpTestingController);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  http.expectOne('api/v1/calendar').flush(calendar);
  http.expectOne('api/v1/calendar/feed').flush({ path });
  await settle();
  const click = async (label: string) => {
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
    await settle();
  };
  return { el, http, settle, click };
}

describe('CalendarPage', () => {
  it('groups releases by month, whatever is known of the day', async () => {
    const { el, click } = await render({
      upcoming: [release('a', '2027-01-01'), release('b', '2027-01'), release('c', '2027')],
      recent: [release('d', '2026-12-04', { out: true, status: { kind: 'in-library' } })],
    });
    const headings = () => [...el.querySelectorAll('section:not(.feed) h2')].map((h) => h.textContent);
    expect(headings()).toEqual(['January 2027', 'Sometime in 2027']);
    const days = [...el.querySelectorAll('.day')].map((d) => d.textContent?.replace(/\s+/g, ' ').trim());
    expect(days).toEqual(['1Fri', 'No day yet', 'No day yet']);
    await click('Recent (1)');
    expect(headings()).toEqual(['December 2026']);
  });

  it('makes a calendar address, and asks before replacing it', async () => {
    const { el, http, settle, click } = await render({ upcoming: [], recent: [] });
    await click('Get Calendar Address');
    http.expectOne({ method: 'POST', url: 'api/v1/calendar/feed' }).flush({ path: 'api/v1/calendar/feed/1-one.ics' });
    await settle();
    const address = () => el.querySelector<HTMLInputElement>('.address input')?.value;
    expect(address()).toBe(new URL('api/v1/calendar/feed/1-one.ics', document.baseURI).href);
    await click('Change or Turn Off');
    expect(el.querySelector('.feed [role=alert]')?.textContent).toContain('stop updating');
    await click('Turn Off');
    http.expectOne({ method: 'DELETE', url: 'api/v1/calendar/feed' }).flush({ path: null });
    await settle();
    expect(address()).toBeUndefined();
  });
});
