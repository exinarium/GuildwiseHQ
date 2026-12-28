import { join } from 'node:path';
import {
  PREFLIGHT_CHECK_IDS,
  PREFLIGHT_FIX_IDS,
  PREFLIGHT_ID_RE,
  PREFLIGHT_STATES,
  PreflightReportSchema,
} from '@aom/shared';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { PDF_UPDATE_NEEDED, pdfPlatformUnsupported } from '../src/browser/status.ts';
import { aiSignInCheck } from '../src/doctor/checks/ai-sign-in.ts';
import { freeDiskCheck } from '../src/doctor/checks/disk.ts';
import { gitHostCheck, remoteHost } from '../src/doctor/checks/git-host.ts';
import { passkeyCheck } from '../src/doctor/checks/passkey.ts';
import { virtualizationCheck } from '../src/doctor/checks/virtualization.ts';
import { uniqueIds } from '../src/doctor/ids.ts';
import { evaluateLegacy } from '../src/doctor/legacy.ts';
import { evaluateDoctor, exitCodeOf, renderJson, renderText, withTimeout } from '../src/doctor/run.ts';
import { FREE_DISK_FAIL_BYTES, FREE_DISK_WARN_BYTES } from '../src/health/disk.ts';
import type { Policy } from '../src/policy/schema.ts';
import { GiB, stubProbes } from './doctor-stub.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();
const conn = (over: Record<string, unknown>) =>
  ({ provider: 'github', host: 'github.com', checkedAt: '2026-12-01T00:00:00.000Z', ...over }) as never;
const key = (workstationId?: string) => ({
  credentialId: 'abc',
  publicKey: 'pk',
  alg: -7,
  rpId: 'x',
  origin: 'https://x',
  ...(workstationId ? { workstationId } : {}),
});

describe('free disk', () => {
  it.each([
    [FREE_DISK_FAIL_BYTES - 1, 'failed', 'free-disk-space'],
    [FREE_DISK_FAIL_BYTES, 'needs_you', 'free-disk-space'],
    [FREE_DISK_WARN_BYTES - 1, 'needs_you', 'free-disk-space'],
    [FREE_DISK_WARN_BYTES, 'ok', undefined],
    [FREE_DISK_WARN_BYTES + 1, 'ok', undefined],
  ])('%d bytes free -> %s', (n, state, fixId) => {
    const r = freeDiskCheck(() => n).record;
    expect(r.state).toBe(state);
    expect(r.fixId).toBe(fixId);
  });
  it('a volume that cannot be measured is waiting, not failed', () => {
    const e = freeDiskCheck(() => {
      throw new Error('statfs');
    });
    expect(e.record.state).toBe('waiting');
    expect(e.lines[0]?.ok).toBe('warn');
  });
  it('thresholds are 1 GiB and 10 GiB', () => {
    expect([FREE_DISK_FAIL_BYTES, FREE_DISK_WARN_BYTES]).toEqual([GiB, 10 * GiB]);
  });
});

describe('git host sign-in', () => {
  const ssh = async () => 'ok' as const;
  it('a connected host is ok', async () => {
    const r = await gitHostCheck({
      connections: [conn({ state: 'connected', account: 'octo' })],
      remotes: [],
      liveSsh: ssh,
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'GitHub connected as octo.' });
  });
  it('nothing connected and no clones: needs_you with connect-code-hosting', async () => {
    const r = await gitHostCheck({
      connections: [conn({ state: 'not_connected' })],
      remotes: [],
      liveSsh: ssh,
    });
    expect(r.record).toMatchObject({ state: 'needs_you', fixId: 'connect-code-hosting' });
  });
  it('a runner set up with SSH keys only (no saved check) is ok through a live ssh check', async () => {
    const asked: string[] = [];
    const r = await gitHostCheck({
      connections: [conn({ state: 'not_connected', problem: 'no_token' })],
      remotes: ['git@github.com:acme/app.git'],
      liveSsh: async (h) => {
        asked.push(h);
        return 'ok';
      },
    });
    expect(asked).toEqual(['github.com']);
    expect(r.record).toMatchObject({ state: 'ok', detail: 'github.com connected over SSH.' });
  });
  it('a recorded ssh check is used without a live one', async () => {
    const r = await gitHostCheck({
      connections: [
        conn({
          state: 'not_connected',
          ssh: {
            defaultMethod: 'ssh',
            key: 'generated',
            check: { state: 'ok', at: '2026-12-01T00:00:00.000Z' },
          },
        }),
      ],
      remotes: [],
      liveSsh: async () => {
        throw new Error('not asked');
      },
    });
    expect(r.record.state).toBe('ok');
  });
  it('a refused ssh key: needs_you with add-ssh-key', async () => {
    const r = await gitHostCheck({
      connections: [conn({ state: 'not_connected' })],
      remotes: ['ssh://git@gitlab.example.com/acme/app.git'],
      liveSsh: async () => 'not_authorized',
    });
    expect(r.record).toMatchObject({ state: 'needs_you', fixId: 'add-ssh-key' });
  });
  it('a changed host key fails', async () => {
    const r = await gitHostCheck({
      connections: [],
      remotes: ['git@github.com:acme/app.git'],
      liveSsh: async () => 'host_key',
    });
    expect(r.record.state).toBe('failed');
    expect(r.lines[0]?.ok).toBe(false);
  });
  it('an unreachable host is waiting', async () => {
    const r = await gitHostCheck({
      connections: [],
      remotes: ['git@github.com:acme/app.git'],
      liveSsh: async () => 'unreachable',
    });
    expect(r.record.state).toBe('waiting');
  });
  it('reads hosts from remotes', () => {
    expect(remoteHost('git@GitHub.com:a/b.git')).toEqual({ host: 'github.com', ssh: true });
    expect(remoteHost('https://gitlab.example.com/a/b')).toEqual({ host: 'gitlab.example.com', ssh: false });
    expect(remoteHost('/srv/repo')).toBeNull();
  });
});

describe('AI runtime sign-in', () => {
  it('claude signed in is ok', async () => {
    const r = await aiSignInCheck({
      runtimes: ['claude-code'],
      status: async () => ({ state: 'connected', account: 'a@b.c' }),
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'Claude signed in as a@b.c.' });
  });
  it('claude not signed in: needs_you with sign-in-ai', async () => {
    const r = await aiSignInCheck({
      runtimes: ['claude-code'],
      status: async () => ({ state: 'not_connected' }),
    });
    expect(r.record).toMatchObject({
      state: 'needs_you',
      fixId: 'sign-in-ai',
      detail: 'Claude is not signed in.',
    });
  });
  it('an expired sign-in says so', async () => {
    const r = await aiSignInCheck({ runtimes: ['claude-code'], status: async () => ({ state: 'expired' }) });
    expect(r.record.detail).toBe('The Claude sign-in expired.');
  });
  it('codex signed in with claude not installed is ok', async () => {
    const r = await aiSignInCheck({
      runtimes: ['claude-code', 'codex'],
      status: async (k) => ({ state: k === 'codex' ? 'connected' : 'unavailable' }),
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'Codex signed in.' });
  });
  it('nothing installed: install-ai-runtime', async () => {
    const r = await aiSignInCheck({
      runtimes: ['claude-code'],
      status: async () => ({ state: 'unavailable' }),
    });
    expect(r.record).toMatchObject({ state: 'needs_you', fixId: 'install-ai-runtime' });
  });
});

describe('approval passkey', () => {
  const pol = (keys: unknown[]) => () => ({ passkeys: keys }) as unknown as Policy;
  it('a passkey trusted for this computer is ok', () => {
    const r = passkeyCheck({ policy: pol([key('ws-1')]), offers: () => [], workstationId: 'ws-1' });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'Created on this computer.' });
  });
  it('a setup passkey made on this computer is ok', () => {
    const r = passkeyCheck({
      policy: pol([]),
      offers: () => [],
      workstationId: 'ws-1',
      localPasskeys: () => 1,
    });
    expect(r.record).toMatchObject({ state: 'ok', detail: 'Created on this computer.' });
  });
  it('none: needs_you with create-approval-passkey', () => {
    const r = passkeyCheck({ policy: pol([]), offers: () => [], workstationId: 'ws-1' });
    expect(r.record).toMatchObject({ state: 'needs_you', fixId: 'create-approval-passkey' });
  });
  it("another workstation's passkey does not count", () => {
    const r = passkeyCheck({ policy: pol([key('ws-2')]), offers: () => [], workstationId: 'ws-1' });
    expect(r.record.state).toBe('needs_you');
  });
  it('an offer waiting: trust-approval-passkey', () => {
    const r = passkeyCheck({
      policy: pol([]),
      offers: () => [{ credentialId: 'abc', workstationId: 'ws-1' }] as never,
      workstationId: 'ws-1',
    });
    expect(r.record).toMatchObject({ state: 'needs_you', fixId: 'trust-approval-passkey' });
  });
  it('an unreadable policy fails', () => {
    const r = passkeyCheck({
      policy: () => {
        throw new Error('bad');
      },
      offers: () => [],
      workstationId: 'ws-1',
    });
    expect(r.record.state).toBe('failed');
  });
});

describe('virtualization', () => {
  const v = (over: Partial<Parameters<typeof virtualizationCheck>[0]>) =>
    virtualizationCheck({
      platform: 'linux',
      osRelease: () => '6.8.0-48-generic',
      env: {},
      windows: async () => null,
      ...over,
    });
  it('no record on native Linux or macOS', async () => {
    expect(await v({})).toBeNull();
    expect(await v({ platform: 'darwin', osRelease: () => null })).toBeNull();
  });
  it('WSL 2 is ok, WSL 1 needs_you', async () => {
    expect((await v({ osRelease: () => '5.15.153.1-microsoft-standard-WSL2' }))?.record.state).toBe('ok');
    expect((await v({ osRelease: () => '4.4.0-19041-Microsoft' }))?.record).toMatchObject({
      state: 'needs_you',
      fixId: 'upgrade-to-wsl2',
    });
  });
  it.each([
    [{ hypervisor: true, firmware: false, wsl: true }, 'ok', undefined],
    [{ hypervisor: true, firmware: false, wsl: false }, 'needs_you', 'turn-on-windows-feature'],
    [{ hypervisor: false, firmware: true, wsl: false }, 'needs_you', 'turn-on-windows-feature'],
    [{ hypervisor: false, firmware: false, wsl: false }, 'needs_you', 'turn-on-virtualization'],
    [null, 'waiting', undefined],
  ])('windows %j -> %s', async (w, state, fixId) => {
    const r = await v({ platform: 'win32', windows: async () => w });
    expect(r?.record.state).toBe(state);
    expect(r?.record.fixId).toBe(fixId);
  });
});

describe('legacy checks as records', () => {
  it('every legacy line has a record; ok maps to ok, off to optional, false to failed', async () => {
    const ok = await evaluateLegacy(stubProbes());
    expect(ok.evals.every((e) => e.record.state === 'ok')).toBe(true);
    const bad = await evaluateLegacy(
      stubProbes({ nodeVersion: 'v18.0.0', pgpFound: () => false, exec: async () => undefined }),
    );
    const byId = Object.fromEntries(bad.evals.map((e) => [e.record.id, e.record.state]));
    expect(byId).toMatchObject({ node: 'failed', 'pinned-fetch': 'optional', 'claude-cli': 'optional' });
    expect(byId['docker-cli']).toBeUndefined();
  });
  it.each([
    ['git', { gitVersion: async () => null }],
    [
      'config',
      {
        loadConfig: () => {
          throw new Error('x');
        },
      },
    ],
    ['server-health', { healthFetch: async () => ({ ok: false, status: 500 }) }],
    ['server-ca', { loadInstanceCa: () => ({ kind: 'refused', path: '/c', reason: 'r' }) as never }],
    ['sandbox', { sandboxState: () => ({ state: 'unavailable', reason: 'no bwrap' }) as never }],
    ['server-connection', { connectionLine: () => ({ ok: false, detail: 'offline' }) }],
  ] as const)('%s ok and failed', async (id, over) => {
    const base = id === 'server-ca' ? { loadInstanceCa: () => ({ kind: 'env', path: '/c' }) as never } : {};
    const good = (await evaluateLegacy(stubProbes(base))).evals.find((e) => e.record.id === id);
    const bad = (await evaluateLegacy(stubProbes(over as never))).evals.find((e) => e.record.id === id);
    expect(good?.record.state).toBe('ok');
    expect(bad?.record.state).toBe('failed');
  });
  it.each([
    ['claude-cli', { exec: async () => undefined }, 'optional'],
    ['devops-box', { probeBwrap: () => ({ ok: false, reason: 'x' }) }, 'warning'],
    [
      'sealing-key',
      {
        sealingKeyId: () => {
          throw new Error('x');
        },
      },
      'warning',
    ],
    ['repos', { scanAllRepos: async () => [] }, 'optional'],
  ] as const)('%s ok and not needs_you without a fix', async (id, over, state) => {
    const good = (await evaluateLegacy(stubProbes())).evals.find((e) => e.record.id === id);
    const bad = (await evaluateLegacy(stubProbes(over as never))).evals.find((e) => e.record.id === id);
    expect(good?.record.state).toBe('ok');
    expect(bad?.record.state).toBe(state);
  });
  it.each([
    ['docker-daemon', { rootlessDaemon: async () => false }],
    ['yt-dlp', { ytDlpLines: async () => [{ ok: 'warn' as const, name: 'yt-dlp', detail: 'old' }] }],
    ['pdf-renderer', { pdfStatus: async () => ({ ready: false, reason: 'missing', detail: 'x' }) as never }],
  ] as const)('%s ok and needs_you', async (id, over) => {
    const good = (await evaluateLegacy(stubProbes())).evals.find((e) => e.record.id === id);
    const bad = (await evaluateLegacy(stubProbes(over as never))).evals.find((e) => e.record.id === id);
    expect(good?.record.state).toBe('ok');
    expect(bad?.record.state).toBe('needs_you');
  });
});

describe('the PDF renderer offer (Fix it now?)', () => {
  const pdfRecord = async (st: object) =>
    (await evaluateLegacy(stubProbes({ pdfStatus: async () => st as never }))).evals.find(
      (e) => e.record.id === 'pdf-renderer',
    )?.record;
  const PLAIN = /playwright|chromium|checksum|@|downgrade|install|\d+\.\d+/i;

  it('a missing browser is offered the fix', async () => {
    expect((await pdfRecord({ ready: false, reason: 'missing', detail: 'x' }))?.fixId).toBe(
      'install-pdf-renderer',
    );
  });
  it.each([
    ['version', PDF_UPDATE_NEEDED],
    ['platform', pdfPlatformUnsupported('win32-x64')],
  ])('an unpinned %s gets no offer and the plain update-needed sentence', async (_c, detail) => {
    const r = await pdfRecord({
      ready: false,
      reason: 'unpinned',
      detail,
      internal: 'playwright-core 1.66.1 x',
    });
    expect(r?.fixId).toBeUndefined();
    expect(r?.state).toBe('needs_you');
    expect(r?.detail).toContain('until Guildwise is updated');
    expect(r?.detail).not.toMatch(PLAIN);
  });
  it('an untrusted folder gets no offer', async () => {
    expect(
      (await pdfRecord({ ready: false, reason: 'untrusted', detail: 'changed' }))?.fixId,
    ).toBeUndefined();
  });
});

describe('administrator fixes on the legacy records', () => {
  const fixOf = async (over: object, id: string) =>
    (await evaluateLegacy(stubProbes(over as never))).evals.find((e) => e.record.id === id)?.record.fixId;
  const noBox = {
    sandboxState: () => ({ state: 'unavailable', reason: 'no user namespaces' }) as never,
    probeBwrap: () => ({ ok: false, reason: 'user namespaces are restricted' }),
  };

  it('a box that cannot start where user namespaces are restricted gets userns-bwrap', async () => {
    const over = { ...noBox, usernsRestricted: () => true };
    expect(await fixOf(over, 'sandbox')).toBe('userns-bwrap');
    expect(await fixOf(over, 'devops-box')).toBe('userns-bwrap');
  });

  it('no userns-bwrap when namespaces are not restricted, the box is fine, or the system is not Linux', async () => {
    expect(await fixOf({ ...noBox, usernsRestricted: () => false }, 'sandbox')).toBeUndefined();
    expect(await fixOf({ ...noBox }, 'devops-box')).toBeUndefined();
    expect(await fixOf({ usernsRestricted: () => true }, 'sandbox')).toBeUndefined();
    expect(await fixOf({ usernsRestricted: () => true }, 'devops-box')).toBeUndefined();
    expect(
      await fixOf({ ...noBox, platform: 'darwin', usernsRestricted: () => true }, 'sandbox'),
    ).toBeUndefined();
  });

  it('a rootless policy whose daemon is not running gets set-up-docker; a running daemon gets none', async () => {
    expect(await fixOf({ rootlessDaemon: async () => false }, 'docker-daemon')).toBe('set-up-docker');
    expect(await fixOf({}, 'docker-daemon')).toBeUndefined();
  });

  it('the fix ids leave the doctor text unchanged', async () => {
    const over = { ...noBox, usernsRestricted: () => true, rootlessDaemon: async () => false };
    const withFix = await evaluateLegacy(stubProbes(over as never));
    const without = await evaluateLegacy(stubProbes({ ...over, usernsRestricted: () => false } as never));
    expect(withFix.evals.map((e) => e.lines)).toEqual(without.evals.map((e) => e.lines));
  });
});

describe('doctor report', () => {
  it('ids are unique and valid, states and fix ids are in the lists, the JSON parses', async () => {
    const evals = await evaluateDoctor(
      stubProbes({
        others: [{ id: 'p2', label: 'A' } as never, { id: 'p2', label: 'B' } as never],
        ytDlpLines: async () => [
          { ok: 'warn', name: 'yt-dlp', detail: 'old' },
          { ok: true, name: 'yt-dlp (not used)', detail: '/a' },
          { ok: true, name: 'yt-dlp (not used)', detail: '/b' },
        ],
      }),
    );
    const report = PreflightReportSchema.parse(JSON.parse(renderJson(evals)));
    expect(report.version).toBe(1);
    const ids = report.checks.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of report.checks) {
      expect(c.id).toMatch(PREFLIGHT_ID_RE);
      expect(PREFLIGHT_CHECK_IDS).toContain(c.id.split(':')[0]?.replace(/-\d+$/, ''));
      expect(PREFLIGHT_STATES).toContain(c.state);
      if (c.fixId) expect(PREFLIGHT_FIX_IDS).toContain(c.fixId);
    }
    for (const id of ['free-disk', 'git-host-sign-in', 'ai-runtime-sign-in', 'approval-passkey'])
      expect(ids).toContain(id);
    expect(ids).not.toContain('virtualization');
  });
  it('uniqueIds numbers repeats', () => {
    const e = (id: string) => ({ record: { id, title: 't', detail: '', state: 'ok' as const }, lines: [] });
    expect(uniqueIds([e('a'), e('a'), e('b:x'), e('b:x')]).map((x) => x.record.id)).toEqual([
      'a',
      'a-2',
      'b:x',
      'b:x-2',
    ]);
  });
  it('a check that does not answer is waiting, prints warn and does not set the exit code', async () => {
    const never = new Promise<never>(() => undefined);
    const evals = await evaluateDoctor(
      stubProbes({
        timeoutScale: 0.001,
        gitConnections: () => never,
        ai: { runtimes: ['claude-code'], status: () => never },
      }),
    );
    const git = evals.find((e) => e.record.id === 'git-host-sign-in');
    expect(git?.record.state).toBe('waiting');
    expect(renderText(evals)).toContain(
      'warn  code hosting: Code hosting did not answer within 0 seconds; check again.',
    );
    expect(exitCodeOf(evals)).toBe(0);
    expect(
      await withTimeout(
        () => 1,
        10,
        () => 2,
      ),
    ).toBe(1);
  });
  it('a seeded fake secret appears in neither the text nor the JSON', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const claude = `sk-ant-oat01-${'b'.repeat(40)}`;
    const evals = await evaluateDoctor(
      stubProbes({
        healthFetch: async () => {
          throw new Error(`refused for token ${token}`);
        },
        gitConnections: async () => [conn({ state: 'not_connected', detail: `token ${token} refused` })],
        ai: {
          runtimes: ['claude-code'],
          status: async () => ({ state: 'connected', account: claude }),
        },
      }),
    );
    const out = `${renderText(evals).join('\n')}\n${renderJson(evals)}`;
    expect(out).not.toContain(token);
    expect(out).not.toContain(claude);
  });
});

describe('guildwise-runner doctor --json', () => {
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  it('prints one JSON document and nothing else on stdout', async () => {
    const dir = tmp();
    const r = await execa(process.execPath, ['--import', 'tsx', cli, 'doctor', '--json', '--data-dir', dir], {
      reject: false,
      env: { AOM_DOCTOR_TIMEOUT_SCALE: '0.2', HOME: dir },
    });
    const report = PreflightReportSchema.parse(JSON.parse(r.stdout));
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining(['node', 'config', 'free-disk']));
    expect(report.checks.find((c) => c.id === 'config')?.state).toBe('failed');
    expect(r.exitCode).toBe(1);
  }, 60_000);
});
