import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');

describe('the release manifest command in a folder whose name has a space', () => {
  let base = '';
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
    base = '';
  });

  const run = (args: string[]): { status: number; out: string } => {
    try {
      return { status: 0, out: execFileSync(process.execPath, args, { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (err) {
      const e = err as { status: number; stderr: string };
      return { status: e.status, out: e.stderr };
    }
  };

  it('still writes the manifest and still refuses a bad call', () => {
    // Real path: node gives import.meta.url the real path of the main module, and the temp folder can sit behind a
    // symlink (macOS /var -> /private/var) or a short name (Windows RUNNER~1).
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'desktop-manifest-')));
    const scripts = join(base, 'gw manifest test');
    mkdirSync(scripts);
    // A copy, not a symlink: a symlinked script has a different real path than the one it is started with.
    const script = join(scripts, 'desktop-manifest.mjs');
    copyFileSync(join(ROOT, 'scripts/desktop-manifest.mjs'), script);
    const out = join(base, 'out');
    mkdirSync(out);
    const name = 'guildwise_2.0.0_amd64.deb';
    writeFileSync(join(out, name), `bytes of ${name}`);
    writeFileSync(join(out, `${name}.meta.json`), JSON.stringify({ name, signed: false }));

    const r = run([script, out, '2.0.0']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('wrote desktop-manifest.json (1 files)');
    for (const f of ['desktop-manifest.json', 'SHA256SUMS', 'release-title.txt', 'release-notes.md'])
      expect(existsSync(join(out, f))).toBe(true);

    // The usage error proves the command body ran: a script that skips it exits 0.
    expect(run([script, out]).status).toBe(2);
  });
});
