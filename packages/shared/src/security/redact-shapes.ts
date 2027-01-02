/** Shapes of secrets that no registry knows: private keys, cloud and forge tokens, JWTs, bearer headers, `password=` values. */
const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|aomr_[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?)/g,
];
const URL_CREDENTIALS = /(\w+:\/\/)[^/\s:@]+:[^/\s@]+@/g;
const KEYED_SECRET =
  /((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credentials?)[\w-]*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi;

/**
 * Replaces the common secret shapes in `text` with `***`: private keys, cloud and forge tokens, JWTs, bearer headers,
 * credentials in a URL and `password=`-style values. Pure: the runner's `redactSecrets` runs its registered secrets first
 * and then this; the server uses it on text it stores (a failure reason) that may carry a secret.
 */
export function redactSecretShapes(text: string): string {
  if (!text) return text;
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, '***');
  return out.replace(URL_CREDENTIALS, '$1***@').replace(KEYED_SECRET, '$1***');
}
