export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One thing Offbeat noted about its own work. */
export interface LogEntry {
  /** Counts up, so newer ones are higher. Starts again when Offbeat does. */
  id: number;
  /** ISO timestamp. */
  at: string;
  level: LogLevel;
  message: string;
  /** What belongs to it, such as an address or an error, one per line. Null when there is nothing. */
  details: string | null;
}

/** `GET /logs?level=&q=` (admins): the latest that fit, newest first. `GET /logs/file` has everything that is kept, as text. */
export interface LogsResponse {
  entries: LogEntry[];
  /** What is written down at all (LOG_LEVEL). */
  level: LogLevel;
}
