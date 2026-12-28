import type { LogEntry, LogLevel } from '@offbeat/shared';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const FILE = 'offbeat.log';
/** Two files of this size at most: the current one and the one before. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 2000;
/** How much of the file is read back at a start, so the page also has what led to a restart. */
const READ_BACK_BYTES = 512 * 1024;
const MAX_DETAILS = 4000;
const WARN = 40;

/** Logs are for showing to others when asking for help, so nothing that signs in anywhere may be in them. */
const SECRET_PAIR = /((?:api[_-]?key|jackett_apikey|passkey|authkey|torrent_pass|password|passwd|secret|token|cookie|authorization)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)(?!null\b|true\b|false\b|\d+[,}])(?:(?:bearer|basic|token)\s+)?[^\s"'&,;}\\]+/gi;
const LOGIN_IN_URL = /(:\/\/)[^\s/:@"]+:[^\s/@"]+@/g;
export const withoutSecrets = (text: string) => text.replace(SECRET_PAIR, '$1(hidden)').replace(LOGIN_IN_URL, '$1(hidden)@');

/**
 * Where the logger writes: standard output as ever, and a file in the config folder with the last
 * entries in memory for Settings, Logs. Every page and cover is a request, so those are left out
 * of the latter two unless one went wrong.
 */
export class LogStore {
  private readonly file: string | null;
  private entries: LogEntry[] = [];
  private nextId = 1;
  private size = 0;

  constructor(
    dir: string | null = null,
    private readonly out: { write(line: string): unknown } = process.stdout,
    private readonly maxFileBytes = MAX_FILE_BYTES,
  ) {
    this.file = dir ? path.join(dir, FILE) : null;
    if (!this.file) return;
    try {
      if (!existsSync(this.file)) return;
      this.size = statSync(this.file).size;
      for (const line of tail(this.file, this.size).split('\n')) this.remember(line);
    } catch {
      // Logs that cannot be read are no reason not to start.
    }
  }

  write(line: string): void {
    this.out.write(line);
    const safe = withoutSecrets(line);
    if (this.remember(safe)) this.append(safe);
  }

  /** Newest first. */
  list({ level = 'debug', text = '', limit = 500 }: { level?: LogLevel; text?: string; limit?: number } = {}): LogEntry[] {
    const least = LEVELS.indexOf(level);
    const wanted = text.toLowerCase();
    const found: LogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && found.length < limit; i--) {
      const entry = this.entries[i]!;
      if (LEVELS.indexOf(entry.level) < least) continue;
      if (wanted && !`${entry.message}\n${entry.details ?? ''}`.toLowerCase().includes(wanted)) continue;
      found.push(entry);
    }
    return found;
  }

  /** Everything that is kept, oldest first. */
  text(): string {
    if (!this.file) return this.entries.map((e) => `${e.at} ${e.level} ${e.message}${e.details ? `\n${e.details}` : ''}\n`).join('');
    return [`${this.file}.1`, this.file].map((file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')).join('');
  }

  /** Answers with whether the line is one worth keeping. */
  private remember(line: string): boolean {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!data || typeof data !== 'object' || typeof data.level !== 'number') return false;
    if (data.level < WARN && ('req' in data || 'res' in data)) return false;
    const { level, time, msg, ...rest } = data;
    // The same on every line, or only for telling requests apart.
    for (const key of ['pid', 'hostname', 'reqId']) delete rest[key];
    this.entries.push({
      id: this.nextId++,
      at: new Date(typeof time === 'number' ? time : Date.now()).toISOString(),
      level: levelOf(level as number),
      message: typeof msg === 'string' && msg ? msg : 'No message',
      details: detailsOf(rest),
    });
    // Not one by one, which would copy the list for every entry.
    if (this.entries.length > MAX_ENTRIES * 1.25) this.entries = this.entries.slice(-MAX_ENTRIES);
    return true;
  }

  private append(line: string) {
    if (!this.file) return;
    try {
      const bytes = Buffer.byteLength(line);
      if (this.size && this.size + bytes > this.maxFileBytes) {
        renameSync(this.file, `${this.file}.1`);
        this.size = 0;
      }
      appendFileSync(this.file, line, { mode: 0o600 });
      this.size += bytes;
    } catch {
      // A full disk must not take the work down that is being logged. Standard output still has it.
    }
  }
}

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const levelOf = (level: number): LogLevel => (level >= 50 ? 'error' : level >= WARN ? 'warn' : level >= 30 ? 'info' : 'debug');

function detailsOf(rest: Record<string, unknown>): string | null {
  const lines = Object.entries(rest).map(([key, value]) => {
    if (key === 'err' && value && typeof value === 'object') {
      const { stack, message } = value as { stack?: unknown; message?: unknown };
      return String(stack ?? message ?? JSON.stringify(value));
    }
    return `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`;
  });
  return lines.length ? lines.join('\n').slice(0, MAX_DETAILS) : null;
}

function tail(file: string, size: number): string {
  const length = Math.min(size, READ_BACK_BYTES);
  const buffer = Buffer.alloc(length);
  const handle = openSync(file, 'r');
  try {
    readSync(handle, buffer, 0, length, size - length);
  } finally {
    closeSync(handle);
  }
  return buffer.toString('utf8');
}
