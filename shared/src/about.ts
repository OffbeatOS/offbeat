/** Work Offbeat does by itself, and how the last time went. */
export interface JobView {
  id: string;
  name: string;
  /** How often, in words. */
  when: string;
  /** ISO timestamps; null when it has not run, or never went well. */
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  /** What went wrong the last time, written for people. */
  error: string | null;
}

/** The machine Offbeat runs on. Only admins get it. */
export interface SystemView {
  /** Size of the database on disk, with what is not merged into it yet. Null when it cannot be read. */
  databaseBytes: number | null;
  /** ffmpeg's version, or null when it does not work: then only what the browser plays by itself plays. */
  ffmpeg: string | null;
  disks: { path: string; use: 'config' | 'music'; freeBytes: number | null; problem: string | null }[];
  jobs: JobView[];
}

/** `GET /about` */
export interface AboutResponse {
  version: string;
  /** ISO timestamp of the last start. */
  startedAt: string;
  system: SystemView | null;
}
