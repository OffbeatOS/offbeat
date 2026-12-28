import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { AboutResponse, SystemView } from '@offbeat/shared';
import { AboutSettings } from './about-settings';

const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();

async function render(system: SystemView | null) {
  TestBed.configureTestingModule({ imports: [AboutSettings], providers: [provideHttpClient(), provideHttpClientTesting()] });
  const fixture = TestBed.createComponent(AboutSettings);
  TestBed.inject(HttpTestingController).expectOne('api/v1/about').flush({ version: '1.2.3', startedAt: hoursAgo(3), system } satisfies AboutResponse);
  await new Promise((resolve) => setTimeout(resolve));
  fixture.detectChanges();
  return (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
}

describe('AboutSettings', () => {
  it('shows an admin what does not work', async () => {
    const text = await render({
      databaseBytes: 3 * 1024 ** 2,
      ffmpeg: null,
      disks: [{ path: '/music', use: 'music', freeBytes: 1024 ** 3, problem: null }],
      jobs: [{ id: 'metadata', name: 'Update artists', when: 'Every 10 minutes', lastRunAt: hoursAgo(1), lastSuccessAt: hoursAgo(5), error: 'MusicBrainz did not answer.' }],
    });
    expect(text).toContain('Version1.2.3');
    expect(text).toContain('Database3 MB');
    expect(text).toContain('Not found.');
    expect(text).toContain('Almost full.');
    expect(text).toContain('MusicBrainz did not answer. Last went well 5 hours ago.');
  });

  it('shows a member the version', async () => {
    const text = await render(null);
    expect(text).toContain('1.2.3');
    expect(text).not.toContain('Database');
  });
});
