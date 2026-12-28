import type { LibrarySettingsView, RootFolderView, ScanStatus } from '@offbeat/shared';

export const scanStatus = (extra: Partial<ScanStatus> = {}): ScanStatus => ({
  state: 'done',
  scanned: 10,
  total: 10,
  matched: 10,
  unmatched: 0,
  finishedAt: new Date().toISOString(),
  error: null,
  ...extra,
});

export const rootFolder = (extra: Partial<RootFolderView> = {}): RootFolderView => ({
  id: 1,
  path: '/music',
  readable: true,
  writable: true,
  freeBytes: 2 * 1024 ** 4,
  problem: null,
  ...extra,
});

export const librarySettings = (extra: Partial<LibrarySettingsView> = {}): LibrarySettingsView => ({
  options: {
    monitorArtists: true,
    monitorAlbums: 'all',
    searchOnAdd: true,
    searchAutomatically: true,
    qualities: ['lossless', 'lossless-hires', 'mp3-320', 'mp3-v0'],
    upgradeUntil: 'lossless',
    naming: '{artist}/{album} ({year})/{disc}{track:00} - {title}',
    recycleFolder: null,
    writeTags: false,
    writeCovers: true,
  },
  rootFolders: [rootFolder()],
  scan: scanStatus(),
  namingExample: 'Burial/Untrue (2007)/02 - Archangel.flac',
  ...extra,
});
