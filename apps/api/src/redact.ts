/** Keeps credentials out of logs, error messages and API responses. */
const SECRET_KEY = /token|secret|password|authorization|api[-_]?key|credential/i;

/** Replaces every occurrence of a known secret value inside a string. Very short values are ignored to avoid mangling text. */
export function redactString(text: string, secrets: (string | undefined | null)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join('[redacted]');
  }
  return out;
}

/** Deep copy with the value of any secret-looking key replaced. Safe to log. */
export function redactDeep<T>(value: T, secrets: (string | undefined | null)[] = [], depth = 0): T {
  if (depth > 8) return '[too deep]' as unknown as T;
  if (typeof value === 'string') return redactString(value, secrets) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redactDeep(v, secrets, depth + 1)])) as T;
  }
  return value;
}
