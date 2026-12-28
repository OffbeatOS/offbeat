import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { LogsResponse } from '@offbeat/shared';
import { LogsSettings } from './logs-settings';

describe('LogsSettings', () => {
  it('shows what happened with its details, and asks again for only problems', async () => {
    TestBed.configureTestingModule({ imports: [LogsSettings], providers: [provideHttpClient(), provideHttpClientTesting()] });
    const fixture = TestBed.createComponent(LogsSettings);
    const http = TestBed.inject(HttpTestingController);
    const page = fixture.nativeElement as HTMLElement;
    const answer = async (url: string, body: LogsResponse) => {
      http.expectOne(url).flush(body);
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
    };
    await answer('api/v1/logs?level=debug&q=', { level: 'info', entries: [{ id: 2, at: '2026-12-28T04:00:00.000Z', level: 'warn', message: 'Album searches paused', details: 'reason: no answer' }] });
    expect(page.textContent).toContain('Album searches paused');
    expect(page.querySelector('pre')!.textContent).toBe('reason: no answer');
    const select = page.querySelector('select')!;
    select.value = 'warn';
    select.dispatchEvent(new Event('change'));
    await answer('api/v1/logs?level=warn&q=', { level: 'info', entries: [] });
    expect(page.textContent).toContain('Nothing to show.');
    fixture.destroy();
  });
});
