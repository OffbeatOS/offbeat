import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IntegrationsSettings } from './integrations-settings';

describe('IntegrationsSettings', () => {
  it('lists what downloads music and what recommends it, with what is connected', async () => {
    TestBed.configureTestingModule({
      imports: [IntegrationsSettings],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(IntegrationsSettings);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne('api/v1/settings/prowlarr').flush({ configured: true, url: 'http://prowlarr:9696', keyEnding: 'abcd' });
    http.expectOne('api/v1/settings/sabnzbd').flush({ configured: false, url: null, keyEnding: null, category: null });
    http.expectOne('api/v1/settings/indexers').flush({ indexers: [], newPosts: { checkedAt: null, error: null } });
    http.expectOne('api/v1/settings/lastfm').flush({ configured: false, keyEnding: null });
    http.verify();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.row')].map((row) => [
      row.querySelector('.name')?.textContent,
      row.querySelector('.configure, .connect, .builtin')?.textContent,
    ]);
    expect(rows).toEqual([
      ['Prowlarr', 'Configure'],
      ['Indexers', 'Add'],
      ['SABnzbd', 'Connect'],
      ['Last.fm', 'Connect'],
      ['ListenBrainz', 'Built in'],
    ]);
  });
});
