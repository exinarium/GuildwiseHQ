export type Fields = Record<string, unknown>;

export interface Logger {
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
}

const SENSITIVE = /authorization|token|secret|password|api[-_]?key/i;

/** A copy of `value` with every sensitive key masked, at any depth. */
export function redact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redact(v)) as T;
  if (value === null || typeof value !== 'object') return value;
  const out: Fields = {};
  for (const [key, v] of Object.entries(value)) out[key] = SENSITIVE.test(key) ? '[redacted]' : redact(v);
  return out as T;
}

/** Writes one JSON line per entry to `sink`. */
export function createLogger(sink: (line: string) => void): Logger {
  const write = (level: string, message: string, fields: Fields = {}) =>
    sink(JSON.stringify({ level, message, ...fields }));
  return {
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
  };
}
