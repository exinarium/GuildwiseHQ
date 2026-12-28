import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../support/env.ts';

// The setup scripts the desktop app runs (`/install/app/<file>`) speak plain words to the person: computer, the Guildwise
// app, private space. Command, flag and file names (`--runner-user`, `guildwise-runner`, `old-runner.tgz`) are shown as
// they are. The step titles still map to the keys the desktop app reads.
const scratch = mkdtempSync(join(tmpdir(), 'aom-plain-words-'));
test.afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OLD_WORDS = /\b(runners?|workstations?|sandbox(es)?|distros?|dedicated user)('s)?\b/i;

/** The text without command, flag, path and file names (tokens joined by `-`, `.`, `/` or `_`, or in backticks). */
const prose = (line: string) =>
  line
    .replace(/`[^`]*`/g, ' ')
    .split(/\s+/)
    .filter((w) => !/[A-Za-z0-9][-_./][A-Za-z0-9]|^--?[a-z]/.test(w.replace(/^[("']+|[)"',.:;]+$/g, '')))
    .join(' ');

const oldWordLines = (lines: string[]) => lines.filter((l) => OLD_WORDS.test(prose(l)));

async function script(file: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/install/app/${file}`);
  expect(res.status, file).toBe(200);
  return res.text();
}

/** The served bash script as a library: everything but its last `main "$@"`. */
async function bashLib(file: string): Promise<string> {
  const lib = join(scratch, `${file}.lib.sh`);
  writeFileSync(lib, (await script(file)).replace(/\nmain "\$@"\s*$/, '\n'));
  return lib;
}

const bash = (code: string, lib: string, ...args: string[]) =>
  spawnSync('bash', ['-c', code, '_', lib, ...args], {
    encoding: 'utf8',
    input: '',
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratch, LANG: 'C.UTF-8' },
  });

for (const file of ['linux.sh', 'macos.sh']) {
  test(`${file}: the renamed steps keep the keys the desktop app reads`, async () => {
    const lib = await bashLib(file);
    const expected: Record<string, string> = {
      'Downloading the Guildwise app': 'download',
      'Installing the Guildwise app': 'download',
      'Looking for an older Guildwise app': 'user',
      'Private space': 'user',
      'Starting the Guildwise app and checking everything': 'service',
      'Pairing with http://x': 'pair',
      Paired: 'pair',
      Connected: 'pair',
      'Setting local permissions': 'policy',
    };
    const r = bash(
      'source "$1" >/dev/null 2>&1; shift; for t in "$@"; do printf "%s\\n" "$(app_step_key "$t")"; done',
      lib,
      ...Object.keys(expected),
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(Object.values(expected));

    // every step title the script shows uses the new words
    const titles = [...(await script(file)).matchAll(/\bstep "([^"$]+)"/g)].map((m) => m[1] as string);
    expect(titles).toContain('Downloading the Guildwise app');
    expect(titles).toContain('Private space');
    expect(oldWordLines(titles)).toEqual([]);
  });

  test(`${file}: the waits, the one administrator prompt and the option errors use plain words`, async () => {
    const lib = await bashLib(file);
    writeFileSync(join(scratch, `${file}.full.sh`), await script(file));
    // the connect wait every install shows, and the list of root actions shown before the one sudo prompt
    const shown = bash(
      [
        'source "$1" >/dev/null 2>&1',
        'SERVER_URL=http://localhost:5173',
        'runner_connected() { return 1; }; read_skip_key() { return 1; }; sleep() { :; }; report() { :; }',
        'wait_until_connected',
        'say "    These steps need administrator rights, asked for once now:"',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: bash code, expanded by bash
        'for a in "${ROOT_ACTIONS[@]}"; do say "      - ${a}"; done',
      ].join('\n'),
      lib,
    );
    expect(shown.stdout).toContain('Waiting for');
    expect(shown.stdout).toContain('asked for once now');
    // every wait label of the script (they are shown as "Waiting for <label>")
    const waits = [...(await script(file)).matchAll(/\bwait_(?:until|required) "([^"]+)"/g)].map(
      (m) => `Waiting for ${m[1]}`,
    );
    // an option the script refuses stops it before any change, with a sentence for the person
    const refused = [
      ['--docker', 'host'],
      ['--docker', 'shared'],
      ['--instance', 'two', '--runner-user', 'current'],
      ['--app', '--runner-user', 'current'],
    ].map((args) => {
      const r = spawnSync('bash', [join(scratch, `${file}.full.sh`), ...args], {
        encoding: 'utf8',
        input: '',
        timeout: 20_000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratch, LANG: 'C.UTF-8' },
      });
      return `${r.stdout}\n${r.stderr}`;
    });
    const lines = [
      ...shown.stdout.split('\n'),
      ...waits,
      ...refused.flatMap((o) => o.split('\n').filter((l) => l.includes('[x]'))),
    ].filter((l) => l.trim());
    expect(oldWordLines(lines)).toEqual([]);
  });
}

test('windows.ps1: the steps and messages the person reads use plain words', async () => {
  const ps1 = await script('windows.ps1');
  const shown = [
    ...ps1.matchAll(
      /\b(?:Start-Step|Complete-Step|Write-(?:Host|Info|Good|Warn|Skipped)|Stop-Install|Wait-Until|Show-NeedsYou)\s+(?:-\w+\s+)?'((?:[^']|'')+)'/g,
    ),
  ].map((m) => (m[1] as string).replace(/''/g, "'"));
  expect(shown.length).toBeGreaterThan(20);
  expect(shown).toContain('Looking for an older Guildwise app');
  expect(oldWordLines(shown)).toEqual([]);
});
