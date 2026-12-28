import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { type CurrentUser, PERMISSIONS, type SignInVia } from '@offbeat/shared';
import { App } from './app';
import { routes } from './app.routes';
import { safeReturnUrl } from './core/guards';
import { Session } from './core/session';

/** Session stand-in so routing can be tested without a server. */
function fakeSession(state: {
  needsAdmin?: boolean;
  user?: CurrentUser | null;
  libraryConfigured?: boolean;
  unknownProxyUser?: string | null;
}) {
  return {
    user: signal(state.user ?? null),
    via: signal<SignInVia | null>(state.user ? 'password' : null),
    signOutUrl: signal<string | null>(null),
    unknownProxyUser: signal<string | null>(state.unknownProxyUser ?? null),
    needsAdmin: signal(state.needsAdmin ?? false),
    libraryConfigured: signal(state.libraryConfigured ?? true),
    unreachable: signal(false),
    ensureLoaded: () => Promise.resolve(),
  };
}

const admin: CurrentUser = { id: 1, username: 'admin', role: 'admin', permissions: [...PERMISSIONS], mustChangePassword: false };

async function boot(session: ReturnType<typeof fakeSession>, url: string) {
  TestBed.configureTestingModule({
    imports: [App],
    providers: [
      provideRouter(routes, withComponentInputBinding()),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: Session, useValue: session },
    ],
  });
  const fixture = TestBed.createComponent(App);
  const router = TestBed.inject(Router);
  await router.navigateByUrl(url);
  await fixture.whenStable();
  return { el: fixture.nativeElement as HTMLElement, router };
}

describe('routing', () => {
  it('sends everyone to onboarding before an admin exists', async () => {
    const { router, el } = await boot(fakeSession({ needsAdmin: true }), '/library');
    expect(router.url).toBe('/onboarding');
    expect(el.querySelector('h1')?.textContent).toBe('Create your account');
    expect(el.querySelector('ob-sidebar')).toBeNull();
  });

  it('asks signed-out visitors to sign in, remembering where they were going', async () => {
    const { router } = await boot(fakeSession({}), '/library');
    expect(router.url).toBe('/login?returnUrl=%2Flibrary');
  });

  it('keeps signed-in users out of onboarding and sign-in', async () => {
    const { router } = await boot(fakeSession({ user: admin }), '/onboarding');
    expect(router.url).toBe('/discover');
    await router.navigateByUrl('/login?returnUrl=%2Factivity');
    expect(router.url).toBe('/activity');
  });

  it('sends an admin without a music folder back to that step', async () => {
    const { router, el } = await boot(fakeSession({ user: admin, libraryConfigured: false }), '/library');
    expect(router.url).toBe('/onboarding');
    expect(el.querySelector('h1')?.textContent).toBe('Your music');
    expect(el.querySelector('[aria-current=step]')?.textContent?.trim()).toBe('2. Your music');
  });

  it('does not hold non-admins at onboarding when there is no music folder', async () => {
    const member: CurrentUser = { id: 2, username: 'member', role: 'user', permissions: [], mustChangePassword: false };
    const { router } = await boot(fakeSession({ user: member, libraryConfigured: false }), '/library');
    expect(router.url).toBe('/library');
  });

  it('keeps Members out of admin settings, landing them on their own', async () => {
    const member: CurrentUser = { id: 2, username: 'member', role: 'user', permissions: [], mustChangePassword: false };
    const { router, el } = await boot(fakeSession({ user: member }), '/settings/users');
    expect(router.url).toBe('/settings/discovery');
    await router.navigateByUrl('/settings');
    expect(router.url).toBe('/settings/discovery');
    expect([...el.querySelectorAll('ob-settings-layout nav a')].map((a) => a.textContent?.trim())).toEqual([
      'Discovery',
      'Account',
      'About',
    ]);
  });

  it('opens Settings, Library for admins', async () => {
    const { router, el } = await boot(fakeSession({ user: admin }), '/settings/library');
    expect(router.url).toBe('/settings/library');
    expect(el.querySelector('ob-settings-layout a.active')?.textContent?.trim()).toBe('Library');
  });

  it('holds someone with a temporary password on the choose-a-password page', async () => {
    const invited: CurrentUser = { id: 3, username: 'ada', role: 'user', permissions: [], mustChangePassword: true };
    const { router, el } = await boot(fakeSession({ user: invited }), '/library');
    expect(router.url).toBe('/change-password');
    expect(el.querySelector('h1')?.textContent).toBe('Choose your password');
    await router.navigateByUrl('/settings/account');
    expect(router.url).toBe('/change-password');
  });

  it('moves someone off an admin page the moment they stop being an admin', async () => {
    const session = fakeSession({ user: admin });
    const { router } = await boot(session, '/settings/users');
    expect(router.url).toBe('/settings/users');
    session.user.set({ ...admin, role: 'user', permissions: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.url).toBe('/settings/discovery');
  });

  it('sends someone the proxy vouched for, with no account here, to a page that says so', async () => {
    const { router, el } = await boot(fakeSession({ unknownProxyUser: 'eve' }), '/library');
    expect(router.url).toBe('/no-account');
    expect(el.querySelector('h1')?.textContent).toBe('No Offbeat account');
    expect(el.textContent).toContain('eve');
  });

  it('only follows in-app return URLs', () => {
    expect(safeReturnUrl('/library')).toBe('/library');
    expect(safeReturnUrl('//evil.example')).toBe('/discover');
    expect(safeReturnUrl('https://evil.example')).toBe('/discover');
    expect(safeReturnUrl(null)).toBe('/discover');
  });
});

describe('app shell', () => {
  it('renders the sidebar, content region, and bottom bar', async () => {
    const { el } = await boot(fakeSession({ user: admin }), '/discover');
    const labels = [...el.querySelectorAll('ob-sidebar ob-nav-item')].map((n) => n.textContent?.trim());
    expect(labels).toEqual(['Discover', 'Search', 'Library', 'Activity', 'Wanted', 'Calendar', 'Settings']);
    expect(el.querySelector('ob-shell-layout main router-outlet')).toBeTruthy();
    expect(el.querySelector('ob-bottom-bar')).toBeTruthy();
    expect(el.querySelector('main ob-bottom-bar')).toBeNull();
  });

  it('marks the current route active in the sidebar', async () => {
    const { el } = await boot(fakeSession({ user: admin }), '/library');
    const active = el.querySelector('ob-sidebar a.active');
    expect(active?.textContent?.trim()).toBe('Library');
    expect(active?.getAttribute('aria-current')).toBe('page');
    expect(el.querySelector('main h1')?.textContent).toBe('Library');
  });

  it('shows the signed-in account in settings', async () => {
    const { el } = await boot(fakeSession({ user: admin }), '/settings/account');
    expect(el.querySelector('ob-account-settings .name')?.textContent).toBe('admin');
    expect(el.querySelector('ob-settings-layout a.active')?.textContent?.trim()).toBe('Account');
  });
});
