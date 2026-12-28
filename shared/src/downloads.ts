/** `GET /settings/sabnzbd`. The key itself never leaves the server; only its last four characters. */
export interface SabnzbdSettingsView {
  configured: boolean;
  url: string | null;
  keyEnding: string | null;
  /** The SABnzbd category downloads are filed under. */
  category: string | null;
}

/** `PUT /settings/sabnzbd`. Checked with SABnzbd before it is saved. */
export interface SabnzbdSettingsRequest {
  url: string;
  /** Leave out to keep the saved key (only when the address stays the same). */
  apiKey?: string;
  category: string;
}
