import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OFFLINE_ENV } from '../src/checks/offline-env.ts';
import { INSTALL_SCRIPTS_OFF_ENV, NO_PM_SWITCH } from '../src/devops/install-env.ts';
import { sandboxEnv } from '../src/sandbox/sandbox.ts';
import { PNPM_VERSION } from '../src/toolchain/pins.ts';
import {
  pnpmDoctorLines,
  pnpmExeTarget,
  pnpmInstallVersion,
  pnpmMinVersion,
  pnpmRefusal,
  pnpmVersionAt,
  pnpmVulnerable,
  repairVulnerablePnpm,
  vulnerablePnpmLinks,
} from '../src/toolchain/pnpm.ts';
import { TOOLS } from '../src/toolchain/stacks.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/** A tool folder with pnpm `version` at `<root>/<dir>`, its four names linked into `<root>/bin`. */
function pnpmAt(root: string, dir: string, version: string, name = 'pnpm'): void {
  const d = join(root, dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(d, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
  mkdirSync(join(root, 'bin'), { recursive: true });
  for (const b of ['pnpm', 'pn', 'pnpx', 'pnx']) {
    const link = join(root, 'bin', b);
    try {
      symlinkSync(join(d, 'pnpm'), link);
    } catch {
      // already linked in this fixture
    }
  }
}

describe('pnpm version policy (GHSA-jg5c-8mvg-5wph)', () => {
  it('12.0.0 to 12.9.x is vulnerable; 12.10.0 and later, and older majors, are not', () => {
    for (const v of ['12.0.0', '12.8.1', '12.9.9']) expect(pnpmVulnerable(v), v).toBe(true);
    for (const v of ['12.10.0', '12.10.1', '12.30.1', '13.0.0', '11.4.0', '10.12.1', '9.15.0'])
      expect(pnpmVulnerable(v), v).toBe(false);
  });

  it('the refusal names the advisory and the version Guildwise needs', () => {
    expect(pnpmRefusal('12.8.1')).toBe(
      'pnpm 12.8.1 has a known vulnerability (GHSA-jg5c-8mvg-5wph, pnpm 12.0.0 to 12.9.x); Guildwise needs 12.10.0 or newer',
    );
  });

  it('the minimum is the pin, raised to 12.10.0 when the pin is vulnerable', () => {
    expect(pnpmMinVersion(undefined)).toBeUndefined();
    expect(pnpmMinVersion('12.8.1')).toBe('12.10.0');
    expect(pnpmMinVersion('12.30.1')).toBe('12.30.1');
    expect(pnpmMinVersion('9.15.0')).toBe('9.15.0');
    expect(pnpmMinVersion('12')).toBe('12');
  });

  it.each([
    [undefined, PNPM_VERSION, false, false],
    ['12.30.1', '12.30.1', false, false],
    ['12.11.0', '12.11.0', false, false],
    ['9.15.0', '9.15.0', false, false],
    ['12.8.1', PNPM_VERSION, true, false],
    ['12', PNPM_VERSION, false, false],
    ['12.30', PNPM_VERSION, false, false],
    ['11', PNPM_VERSION, false, true],
    ['12.31', PNPM_VERSION, false, true],
  ])('install version for pin %s: %s', (pin, version, noted, refused) => {
    const r = pnpmInstallVersion(pin);
    expect(r.version).toBe(version);
    expect(!!r.note).toBe(noted);
    expect(!!r.refusal).toBe(refused);
    if (noted) expect(r.note).toContain('known vulnerability');
  });

  it('no install path names a vulnerable pnpm: the recipe for pin 12.8.1 installs the pinned release', () => {
    const spec = TOOLS['node-pnpm'];
    if (!spec) throw new Error('no node-pnpm tool');
    const steps = spec.recipes({ pmVersion: '12.8.1' }, 'win32').any ?? [];
    expect(steps.flatMap((s) => s.args)).toContain(`pnpm@${PNPM_VERSION}`);
    const bare = spec.recipes({}, 'win32').any ?? [];
    expect(bare.flatMap((s) => s.args)).toContain(`pnpm@${PNPM_VERSION}`);
    expect(spec.refuseVersion?.('12.8.1')).toContain('Guildwise needs 12.10.0 or newer');
    expect(spec.refuseVersion?.('12.30.1')).toBeNull();
    expect(spec.minVersion?.({ pmVersion: '12.8.1' })).toBe('12.10.0');
    expect(spec.versionPinned).toBe(true);
    expect(spec.manual?.({}, 'linux')).toContain(PNPM_VERSION);
  });

  it('PNPM_VERSION is the repository root packageManager pin, and not vulnerable', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as {
      packageManager: string;
    };
    expect(pkg.packageManager.split('+')[0]).toBe(`pnpm@${PNPM_VERSION}`);
    expect(pnpmVulnerable(PNPM_VERSION)).toBe(false);
  });

  it('the native package target: glibc Linux and macOS on x64/arm64 only', () => {
    expect(pnpmExeTarget('linux', 'x64')).toBe('linux-x64');
    expect(pnpmExeTarget('darwin', 'arm64')).toBe('darwin-arm64');
    expect(pnpmExeTarget('linux', 'ia32')).toBeNull();
    expect(pnpmExeTarget('win32', 'x64')).toBeNull();
  });
});

describe('pnpmVersionAt (never runs the binary)', () => {
  it('reads the package.json beside the real path, for the checked layout and the npm layout', () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'pnpm/12.30.1', '12.30.1');
    expect(pnpmVersionAt(join(root, 'bin', 'pnpm'))).toBe('12.30.1');
    const old = tmp('aom-pnpm-');
    pnpmAt(old, 'lib/node_modules/pnpm', '12.8.1');
    expect(pnpmVersionAt(join(old, 'bin', 'pnx'))).toBe('12.8.1');
  });

  it('a native package beside it counts; another package, or nothing, gives null', () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'x', '12.8.1', '@pnpm/exe.linux-x64');
    expect(pnpmVersionAt(join(root, 'bin', 'pnpm'))).toBe('12.8.1');
    const other = tmp('aom-pnpm-');
    pnpmAt(other, 'x', '1.0.0', 'not-pnpm');
    expect(pnpmVersionAt(join(other, 'bin', 'pnpm'))).toBeNull();
    expect(pnpmVersionAt(join(other, 'bin', 'missing'))).toBeNull();
  });
});

describe('repairVulnerablePnpm (runner start and hourly)', () => {
  const logs = () => {
    const info: string[] = [];
    const warn: string[] = [];
    return { info, warn, log: { info: (l: string) => info.push(l), warn: (l: string) => warn.push(l) } };
  };

  it('nothing to do without a Guildwise pnpm or with a safe one', async () => {
    const l = logs();
    let asked = 0;
    const ensure = async () => {
      asked++;
      return { status: 'installed' };
    };
    expect(
      await repairVulnerablePnpm({ root: tmp('aom-pnpm-'), ensure, log: l.log, warned: new Set() }),
    ).toBe(false);
    const safe = tmp('aom-pnpm-');
    pnpmAt(safe, 'pnpm/12.30.1', '12.30.1');
    expect(await repairVulnerablePnpm({ root: safe, ensure, log: l.log, warned: new Set() })).toBe(false);
    expect(asked).toBe(0);
  });

  it('12.8.1 is replaced through the checked install and the replacement is logged', async () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'lib/node_modules/pnpm', '12.8.1');
    expect(vulnerablePnpmLinks(root).map((x) => x.name)).toEqual(['pnpm', 'pn', 'pnpx', 'pnx']);
    const l = logs();
    const still = await repairVulnerablePnpm({
      root,
      ensure: async () => {
        // what the verified install does: relinks every name to the new version
        pnpmAt(root, 'pnpm/12.30.1', '12.30.1');
        for (const b of ['pnpm', 'pn', 'pnpx', 'pnx']) {
          const link = join(root, 'bin', b);
          unlinkSync(link);
          symlinkSync(join(root, 'pnpm', '12.30.1', 'pnpm'), link);
        }
        return { status: 'installed', version: '12.30.1' };
      },
      log: l.log,
      warned: new Set(),
    });
    expect(still).toBe(false);
    expect(l.info).toEqual(['pnpm: replaced 12.8.1 with 12.30.1 (checksum-verified download)']);
    expect(l.warn).toEqual([]);
  });

  it('a failed verification keeps the old pnpm, is warned once per reason, and asks to retry', async () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'lib/node_modules/pnpm', '12.8.1');
    const l = logs();
    const warned = new Set<string>();
    const ensure = async () => ({ status: 'failed', detail: 'checksum mismatch: refused (x)' });
    expect(await repairVulnerablePnpm({ root, ensure, log: l.log, warned })).toBe(true);
    expect(await repairVulnerablePnpm({ root, ensure, log: l.log, warned })).toBe(true);
    expect(l.warn).toHaveLength(1);
    expect(l.warn[0]).toContain('Guildwise needs 12.10.0 or newer');
    expect(l.warn[0]).toContain('pnpm upgrade failed: checksum mismatch: refused (x)');
    expect(l.warn[0]).toContain('pnpm 12.8.1 stays in use until the verified download succeeds');
    expect(pnpmVersionAt(join(root, 'bin', 'pnpm'))).toBe('12.8.1');
  });

  it('downloads waiting for a yes on this computer say so; a thrown ensure is reported, not raised', async () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'lib/node_modules/pnpm', '12.8.1');
    const l = logs();
    await repairVulnerablePnpm({
      root,
      ensure: async () => ({
        status: 'needs_access',
        detail: 'Waiting for your answer on the Desk: install pnpm',
      }),
      log: l.log,
      warned: new Set(),
    });
    expect(l.warn[0]).toContain('check the environment again on the Desk');
    await repairVulnerablePnpm({
      root,
      ensure: async () => {
        throw new Error('offline');
      },
      log: l.log,
      warned: new Set(),
    });
    expect(l.warn[1]).toContain('pnpm upgrade failed: offline');
  });

  it('a busy runner waits for the next tick', async () => {
    const root = tmp('aom-pnpm-');
    pnpmAt(root, 'lib/node_modules/pnpm', '12.8.1');
    let asked = 0;
    const r = await repairVulnerablePnpm({
      root,
      busy: () => true,
      ensure: async () => {
        asked++;
        return { status: 'installed' };
      },
      log: logs().log,
      warned: new Set(),
    });
    expect(r).toBe(true);
    expect(asked).toBe(0);
  });
});

describe('pnpm never switches to a repository pin (agents, DevOps installs, checks)', () => {
  const keys = { pnpm_config_pm_on_fail: 'ignore', pnpm_config_manage_package_manager_versions: 'false' };
  it('DevOps installs, the check sandbox and agent shells carry both keys', () => {
    expect(NO_PM_SWITCH).toMatchObject(keys);
    expect(INSTALL_SCRIPTS_OFF_ENV).toMatchObject(keys);
    expect(OFFLINE_ENV).toMatchObject(keys);
    const home = tmp('aom-pnpm-home-');
    const env = sandboxEnv(
      { home, configDir: join(home, 'c'), scratch: join(home, 's'), tmp: join(home, 't') } as never,
      home,
    );
    expect(env).toMatchObject(keys);
  });
});

describe('doctor pnpm line', () => {
  it('safe: ok with the path and version; vulnerable: not ok, names 12.10.0 and the repair; none: no line', () => {
    const safe = tmp('aom-pnpm-');
    pnpmAt(safe, 'pnpm/12.30.1', '12.30.1');
    expect(pnpmDoctorLines(safe)).toEqual([
      { ok: true, name: 'pnpm', detail: `${join(safe, 'bin', 'pnpm')} 12.30.1` },
    ]);
    const old = tmp('aom-pnpm-');
    pnpmAt(old, 'lib/node_modules/pnpm', '12.8.1');
    const [line] = pnpmDoctorLines(old);
    expect(line?.ok).toBe(false);
    expect(line?.detail).toContain('Guildwise needs 12.10.0 or newer');
    expect(line?.detail).toContain('replaces it with a checked download at its next start');
    expect(pnpmDoctorLines(tmp('aom-pnpm-'))).toEqual([]);
  });
});
