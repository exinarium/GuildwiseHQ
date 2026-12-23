import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { redact, redactSecrets } from '../secrets/redact.ts';

/**
 * The output folder of a benchmark run under the maintenance permission is scanned before any copy of it leaves the data
 * dir. A file holding a real credential (a sign-in value or its base64 form, or a secret registered in this process) is
 * replaced by a short `<name>.withheld.txt`; so is a file too large or not readable to scan (fail closed). A file that only
 * matches a secret shape (a placeholder, an example key format, `password=`) is kept and listed as flagged. Links are
 * removed, never followed. The summary (names only, never values) is `secret-scan.txt`.
 */
export const WITHHELD_TEXT =
  'Withheld: this file contained a sign-in secret. The original was deleted by the runner.\n';
const MAX_SCAN_BYTES = 200 * 1024 * 1024;

export interface ScanResult {
  files: number;
  /** Deleted: a real credential (a sign-in value or a registered secret), too large, or unreadable. */
  withheld: string[];
  /** Kept: only a secret shape matched (placeholder, example key, `password=`); names only. */
  flagged: string[];
  /** The output folder itself could not be read: nothing was scanned and no summary was written. */
  missing?: boolean;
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

/** `text` with every known value (and its base64 forms) replaced by `***`; for the live console tail. */
export function maskKnown(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const n of needles(secrets).sort((a, b) => b.length - a.length)) out = out.split(n).join('***');
  return out;
}

type Hit = 'secret' | 'pattern' | null;

/** `secret`: a sign-in value or a registered secret is in the text; `pattern`: only a secret shape matched. */
function secretHit(text: string, values: readonly string[]): Hit {
  if (values.some((v) => text.includes(v))) return 'secret';
  if (redact(text) !== text) return 'secret';
  return redactSecrets(text) !== text ? 'pattern' : null;
}

export function scanOutput(dir: string, secrets: readonly string[]): ScanResult {
  const values = needles(secrets);
  const result: ScanResult = { files: 0, withheld: [], flagged: [] };
  let rootNames: string[];
  try {
    rootNames = readdirSync(dir);
  } catch {
    return { ...result, missing: true };
  }
  const withhold = (p: string): void => {
    rmSync(p, { recursive: true, force: true });
    writeFileSync(`${p}.withheld.txt`, WITHHELD_TEXT, { mode: 0o600 });
    result.withheld.push(relative(dir, p));
  };
  const walk = (d: string, names: string[]): void => {
    for (const name of names) {
      const p = join(d, name);
      try {
        const st = lstatSync(p);
        if (st.isSymbolicLink()) {
          rmSync(p, { force: true });
          continue;
        }
        if (st.isDirectory()) {
          walk(p, readdirSync(p));
          continue;
        }
        if (!st.isFile()) continue;
        result.files++;
        const hit = st.size > MAX_SCAN_BYTES ? 'secret' : secretHit(readFileSync(p, 'utf8'), values);
        if (hit === 'secret') withhold(p);
        else if (hit === 'pattern') result.flagged.push(relative(dir, p));
      } catch {
        // not readable (or a folder that cannot be listed): it never leaves unscanned
        withhold(p);
      }
    }
  };
  walk(dir, rootNames);
  const list = (names: string[]) => names.map((n) => `- ${n}\n`).join('');
  writeFileSync(
    join(dir, 'secret-scan.txt'),
    `Files scanned: ${result.files}\nFiles withheld: ${result.withheld.length}\n${list(result.withheld)}Files flagged (secret shape only, kept): ${result.flagged.length}\n${list(result.flagged)}`,
    { mode: 0o600 },
  );
  return result;
}
