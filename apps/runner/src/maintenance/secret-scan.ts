import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { redactSecrets } from '../secrets/redact.ts';

/**
 * The output folder of a benchmark run under the maintenance permission is scanned before any copy of it leaves the data
 * dir: a file holding a sign-in secret (its value, its base64 form, or a common secret shape) is replaced by a short
 * `<name>.withheld.txt`. Links are removed, never followed. The summary (names only, never values) is `secret-scan.txt`.
 */
export const WITHHELD_TEXT =
  'Withheld: this file contained a sign-in secret. The original was deleted by the runner.\n';
const MAX_SCAN_BYTES = 200 * 1024 * 1024;

export interface ScanResult {
  files: number;
  withheld: string[];
}

function needles(secrets: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of secrets) {
    if (!s || s.length < 8) continue;
    out.add(s);
    out.add(Buffer.from(s, 'utf8').toString('base64'));
    out.add(Buffer.from(s, 'utf8').toString('base64url'));
  }
  return [...out];
}

function holdsSecret(text: string, values: readonly string[]): boolean {
  if (values.some((v) => text.includes(v))) return true;
  return redactSecrets(text) !== text;
}

export function scanOutput(dir: string, secrets: readonly string[]): ScanResult {
  const values = needles(secrets);
  const result: ScanResult = { files: 0, withheld: [] };
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        rmSync(p, { force: true });
        continue;
      }
      if (st.isDirectory()) {
        walk(p);
        continue;
      }
      if (!st.isFile()) continue;
      result.files++;
      const text = st.size > MAX_SCAN_BYTES ? null : readFileSync(p, 'utf8');
      if (text === null || holdsSecret(text, values)) {
        rmSync(p, { force: true });
        writeFileSync(`${p}.withheld.txt`, WITHHELD_TEXT, { mode: 0o600 });
        result.withheld.push(relative(dir, p));
      }
    }
  };
  walk(dir);
  writeFileSync(
    join(dir, 'secret-scan.txt'),
    `Files scanned: ${result.files}\nFiles withheld: ${result.withheld.length}\n${result.withheld.map((n) => `- ${n}\n`).join('')}`,
    { mode: 0o600 },
  );
  return result;
}
