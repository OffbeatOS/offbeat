/**
 * What an indexer hands over for a release, and a download client takes. A magnet link can hold a
 * private tracker's key, so it is treated like a download address: never logged or sent to the browser.
 */
export type ReleaseFile =
  | { kind: 'nzb'; content: Uint8Array<ArrayBuffer> }
  | { kind: 'torrent'; content: Uint8Array<ArrayBuffer> }
  | { kind: 'magnet'; uri: string };
