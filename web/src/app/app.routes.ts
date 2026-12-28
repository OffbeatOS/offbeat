import type { Route, Routes } from '@angular/router';
import { adminGuard, noAccountGuard, onboardingGuard, passwordChangeGuard, signedInGuard, signedOutGuard } from './core/guards';
import type { IconName } from './shared/icon/icon';

const placeholder = (
  path: string,
  heading: string,
  icon: IconName,
  emptyHeading: string,
  emptyMessage: string,
): Route => ({
  path,
  title: heading,
  loadComponent: () => import('./shared/page/placeholder-page').then((m) => m.PlaceholderPage),
  data: { heading, icon, emptyHeading, emptyMessage },
});

export const routes: Routes = [
  {
    path: 'onboarding',
    title: 'Set up',
    canActivate: [onboardingGuard],
    loadComponent: () =>
      import('./features/onboarding/onboarding-page').then((m) => m.OnboardingPage),
  },
  {
    path: 'login',
    title: 'Sign in',
    canActivate: [signedOutGuard],
    loadComponent: () => import('./features/auth/login-page').then((m) => m.LoginPage),
  },
  {
    path: 'no-account',
    title: 'No account',
    canActivate: [noAccountGuard],
    loadComponent: () => import('./features/auth/no-account-page').then((m) => m.NoAccountPage),
  },
  {
    path: 'change-password',
    title: 'Choose your password',
    canActivate: [passwordChangeGuard],
    loadComponent: () =>
      import('./features/auth/change-password-page').then((m) => m.ChangePasswordPage),
  },
  {
    // Everything signed in lives inside the shell, which stays mounted across pages.
    path: '',
    canActivate: [signedInGuard],
    loadComponent: () => import('./shared/shell/shell-layout').then((m) => m.ShellLayout),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'discover' },
      {
        path: 'discover',
        title: 'Discover',
        loadComponent: () => import('./features/discover/discover-page').then((m) => m.DiscoverPage),
      },
      {
        path: 'tag/:tag',
        title: 'Tag',
        loadComponent: () => import('./features/tag/tag-page').then((m) => m.TagPage),
      },
      {
        path: 'search',
        title: 'Search',
        loadComponent: () => import('./features/search/search-page').then((m) => m.SearchPage),
      },
      {
        path: 'library',
        title: 'Library',
        loadComponent: () => import('./features/library/library-page').then((m) => m.LibraryPage),
      },
      {
        path: 'artist/:mbid',
        title: 'Artist',
        loadComponent: () => import('./features/artist/artist-page').then((m) => m.ArtistPage),
      },
      {
        path: 'album/:mbid',
        title: 'Album',
        loadComponent: () => import('./features/album/album-page').then((m) => m.AlbumPage),
      },
      {
        path: 'activity',
        title: 'Activity',
        loadComponent: () => import('./features/activity/activity-page').then((m) => m.ActivityPage),
      },
      {
        path: 'manage/import',
        title: 'Import files',
        canActivate: [adminGuard],
        loadComponent: () => import('./features/manage/import-page').then((m) => m.ImportPage),
      },
      {
        path: 'wanted',
        title: 'Wanted',
        loadComponent: () => import('./features/wanted/wanted-page').then((m) => m.WantedPage),
      },
      {
        path: 'calendar',
        title: 'Calendar',
        loadComponent: () => import('./features/calendar/calendar-page').then((m) => m.CalendarPage),
      },
      {
        path: 'settings',
        loadComponent: () =>
          import('./features/settings/settings-layout').then((m) => m.SettingsLayout),
        children: [
          { path: '', pathMatch: 'full', redirectTo: 'integrations' },
          {
            path: 'integrations',
            title: 'Integrations settings',
            canActivate: [adminGuard],
            loadComponent: () =>
              import('./features/settings/integrations-settings').then((m) => m.IntegrationsSettings),
          },
          {
            path: 'integrations/prowlarr',
            title: 'Prowlarr settings',
            canActivate: [adminGuard],
            loadComponent: () =>
              import('./features/settings/prowlarr-settings').then((m) => m.ProwlarrSettings),
          },
          {
            path: 'integrations/indexers',
            title: 'Indexer settings',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/indexers-settings').then((m) => m.IndexersSettings),
          },
          {
            path: 'integrations/download-clients',
            title: 'Download clients',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/download-clients-settings').then((m) => m.DownloadClientsSettings),
          },
          { path: 'integrations/sabnzbd', redirectTo: 'integrations/download-clients' },
          {
            path: 'integrations/lastfm',
            title: 'Last.fm settings',
            canActivate: [adminGuard],
            loadComponent: () =>
              import('./features/settings/lastfm-settings').then((m) => m.LastfmSettings),
          },
          {
            path: 'library',
            title: 'Library settings',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/library-settings').then((m) => m.LibrarySettings),
          },
          {
            path: 'releases',
            title: 'Release settings',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/releases-settings').then((m) => m.ReleasesSettings),
          },
          {
            path: 'lists',
            title: 'Lists',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/lists-settings').then((m) => m.ListsSettings),
          },
          {
            path: 'lists/exclusions',
            title: 'Never added',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/list-exclusions-settings').then((m) => m.ListExclusionsSettings),
          },
          {
            path: 'discovery',
            title: 'Discovery settings',
            loadComponent: () =>
              import('./features/settings/discovery-settings').then((m) => m.DiscoverySettings),
          },
          {
            path: 'users',
            title: 'Users',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/users-settings').then((m) => m.UsersSettings),
          },
          {
            path: 'account',
            title: 'Account settings',
            loadComponent: () =>
              import('./features/settings/account-settings').then((m) => m.AccountSettings),
          },
          {
            path: 'notifications',
            title: 'Notifications',
            canActivate: [adminGuard],
            loadComponent: () =>
              import('./features/settings/notifications-settings').then((m) => m.NotificationsSettings),
          },
          {
            path: 'logs',
            title: 'Logs',
            canActivate: [adminGuard],
            loadComponent: () => import('./features/settings/logs-settings').then((m) => m.LogsSettings),
          },
          {
            path: 'about',
            title: 'About',
            loadComponent: () => import('./features/settings/about-settings').then((m) => m.AboutSettings),
          },
        ],
      },
      {
        path: 'more',
        title: 'More',
        loadComponent: () => import('./features/more/more-page').then((m) => m.MorePage),
      },
      placeholder(
        '**',
        'Not found',
        'alert',
        'This page does not exist',
        'Check the address, or pick a destination from the menu.',
      ),
    ],
  },
];
