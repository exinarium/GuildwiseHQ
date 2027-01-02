import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GH_CLI_PIN, type GhPin } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { renderBash, renderPowerShell } from '../src/installer/render.ts';

const base = {
  serverUrl: 'https://hq.example.com',
  pairingCode: 'ABCD-EFGH',
  sessionToken: 'tok_0123456789abcdefghij',
  workstationName: 'Desk',
  release: { version: '1.2.3', sha256: 'f'.repeat(64) },
  generatedAt: new Date('2026-10-07T08:00:00Z'),
  expiresAt: new Date('2026-10-07T08:30:00Z'),
};

const PINNED: GhPin = {
  version: '2.107.0',
  files: {
    'linux-x64': { file: 'gh_2.107.0_linux_amd64.tar.gz', sha256: 'a'.repeat(64) },
    'linux-arm64': { file: 'gh_2.107.0_linux_arm64.tar.gz', sha256: 'b'.repeat(64) },
    'darwin-x64': { file: 'gh_2.107.0_macOS_amd64.zip', sha256: 'c'.repeat(64) },
    'darwin-arm64': { file: 'gh_2.107.0_macOS_arm64.zip', sha256: 'd'.repeat(64) },
  },
};

describe('rendered installers bring the pinned gh', () => {
  for (const os of ['linux', 'macos'] as const) {
    it(`${os}: carries the pinned version, files and digests and runs install_gh`, () => {
      const sh = renderBash(os, { ...base, gh: PINNED });
      expect(sh).toContain("GH_VERSION='2.107.0'");
      expect(sh).toContain("GH_FILE_LINUX_X64='gh_2.107.0_linux_amd64.tar.gz'");
      expect(sh).toContain(`GH_SHA256_LINUX_X64='${'a'.repeat(64)}'`);
      expect(sh).toContain(`GH_SHA256_DARWIN_ARM64='${'d'.repeat(64)}'`);
      const main = sh.slice(sh.lastIndexOf('  STEP_TOTAL='));
      expect(main).toMatch(/step "Installing GitHub's sign-in tool"; install_gh/);
      // the runner's own folder, never PATH and never a user-wide gh config
      expect(sh).toContain('dest="${DATA_DIR}/tools/gh/${GH_VERSION}"');
      expect(sh).toContain('"${DATA_DIR}/secrets/gh"');
      const step = sh.slice(sh.indexOf('install_gh() {'), sh.indexOf('\n}\n', sh.indexOf('install_gh() {')));
      expect(step).not.toMatch(/\.config\/gh|\/usr\/local\/bin|ln -s|PATH=/);
    });
  }

  it('the default pin is the shared one; a digest that is not pinned renders empty', () => {
    const sh = renderBash('linux', base);
    expect(sh).toContain(`GH_VERSION='${GH_CLI_PIN.version}'`);
    expect(sh).toContain(`GH_SHA256_LINUX_X64='${GH_CLI_PIN.files['linux-x64'].sha256}'`);
    expect(sh).toMatch(/GH_SHA256_LINUX_X64='[0-9a-f]{64}'/);
    const bad: GhPin = {
      ...PINNED,
      files: { ...PINNED.files, 'linux-x64': { file: 'x.tar.gz', sha256: 'nope' } },
    };
    expect(renderBash('linux', { ...base, gh: bad })).toContain("GH_SHA256_LINUX_X64=''");
  });

  it('windows needs no gh step of its own: it runs the Linux script in WSL', () => {
    const ps = renderPowerShell({
      ...base,
      scriptUrl: 'https://hq.example.com/install/t/install.ps1',
      linuxScriptUrl: 'https://hq.example.com/install/t/install-linux-wsl.sh',
    });
    expect(ps).toContain('install-linux-wsl.sh');
    expect(ps).not.toMatch(/cli\/cli\/releases|gh\.exe/);
  });
});

/** The install_gh step, run for real against a local archive with a stub curl. */
describe('install_gh', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fn(script: string, name: string): string {
    const start = script.indexOf(`${name}() {`);
    return script.slice(start, script.indexOf('\n}\n', start) + 3);
  }

  function run(sum: (real: string) => string, tmpEnv?: (d: string) => string) {
    const d = mkdtempSync(join(tmpdir(), 'install-gh-'));
    dirs.push(d);
    const pkg = join(d, 'pkg', 'gh_2.107.0_linux_amd64', 'bin');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'gh'), '#!/bin/sh\necho gh\n');
    chmodSync(join(pkg, 'gh'), 0o755);
    const archive = join(d, 'gh.tar.gz');
    spawnSync('tar', ['-czf', archive, '-C', join(d, 'pkg'), 'gh_2.107.0_linux_amd64']);
    const real = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const bin = join(d, 'bin');
    mkdirSync(bin);
    // curl -fsSL --proto =https -o <out> <url>: copy the local archive
    writeFileSync(
      join(bin, 'curl'),
      `#!/bin/sh\necho "$5" >> '${join(d, 'curl-out')}'\ncp '${archive}' "$5"\n`,
    );
    writeFileSync(join(bin, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n');
    chmodSync(join(bin, 'curl'), 0o755);
    chmodSync(join(bin, 'uname'), 0o755);
    const script = renderBash('linux', {
      ...base,
      gh: {
        ...PINNED,
        files: { ...PINNED.files, 'linux-x64': { file: 'gh_2.107.0_linux_amd64.tar.gz', sha256: sum(real) } },
      },
    });
    const header = script.slice(script.indexOf('GH_VERSION='), script.indexOf('CURRENT_STEP=installer'));
    const body = [
      header,
      `DATA_DIR='${join(d, 'data')}'`,
      "APP_NAME='Test'",
      'as_runner() { "$@"; }',
      'note() { :; }',
      'step_ok() { echo "OK $1"; }',
      'step_warn() { echo "WARN $1"; }',
      fn(script, 'gh_asset'),
      fn(script, 'install_gh'),
      'install_gh; echo "rc=$?"',
    ].join('\n');
    const r = spawnSync('bash', ['-c', body], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: d, ...(tmpEnv ? { TMPDIR: tmpEnv(d) } : {}) },
    });
    const curlOut = existsSync(join(d, 'curl-out')) ? readFileSync(join(d, 'curl-out'), 'utf8').trim() : '';
    return { out: r.stdout + r.stderr, data: join(d, 'data'), home: d, curlOut };
  }

  it('installs the checked archive into <data>/tools/gh/<version> with a private config folder', () => {
    const r = run((s) => s);
    expect(r.out).toContain('OK ');
    expect(r.out).toContain('rc=0');
    expect(existsSync(join(r.data, 'tools', 'gh', '2.107.0', 'bin', 'gh'))).toBe(true);
    expect(statSync(join(r.data, 'secrets', 'gh')).mode & 0o777).toBe(0o700);
    expect(existsSync(join(r.home, '.config', 'gh'))).toBe(false);
  });

  it('unpacks in a work folder under the data folder, never the system temp folder, and leaves none behind', () => {
    // a system temp folder that is not usable at all: the old code failed here
    const r = run(
      (s) => s,
      (d) => join(d, 'no-such-tmp'),
    );
    expect(r.out).toContain('OK ');
    expect(r.curlOut.startsWith(`${join(r.data, 'tools', 'gh')}/.install.`)).toBe(true);
    expect(readdirSync(join(r.data, 'tools', 'gh'))).toEqual(['2.107.0']);
  });

  it('a wrong digest still installs nothing and leaves no work folder', () => {
    const r = run(() => 'e'.repeat(64));
    expect(r.curlOut.startsWith(`${join(r.data, 'tools', 'gh')}/.install.`)).toBe(true);
    expect(readdirSync(join(r.data, 'tools', 'gh'))).toEqual([]);
  });

  it('is fail-soft and installs nothing when the digest does not match', () => {
    const r = run(() => 'e'.repeat(64));
    expect(r.out).toContain('WARN ');
    expect(r.out).toContain('rc=0');
    expect(existsSync(join(r.data, 'tools', 'gh', '2.107.0'))).toBe(false);
  });

  it('skips with one line when this release has no pinned digest', () => {
    const r = run(() => '');
    expect(r.out).toMatch(/WARN .*not pinned/);
    expect(r.out).toContain('rc=0');
  });
});
