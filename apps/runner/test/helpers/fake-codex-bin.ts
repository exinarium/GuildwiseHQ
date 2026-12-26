import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * GWP-650: a stand-in codex binary for the DevOps box tests, given to the adapter through its `boxedBin` hook. `codex
 * --version` prints `codex-cli <version>` (the runner reads the version from the binary itself, as it does from the real one);
 * with `null` it fails, so the version cannot be read. Any other call exits 0, as `/usr/bin/true` did.
 */
export function fakeCodexBin(
  version: string | null,
  output = `codex-cli ${version}`,
): { path: string; real: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-codex-'));
  const path = join(dir, 'codex');
  const answer = version === null ? 'exit 3' : `printf '%s\\n' '${output}'`;
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  ${answer}\nfi\nexit 0\n`);
  chmodSync(path, 0o755);
  return { path, real: realpathSync(path) };
}
