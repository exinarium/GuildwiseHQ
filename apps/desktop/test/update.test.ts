import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DesktopFile, type DesktopReleaseManifest, desktopTrustedComment } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { minisign, TEST_PUBKEY } from '../../server/test/helpers/signed-release.ts';
import { linuxApply, MAC_SWAP_SCRIPT, macApply, windowsApply } from '../src/core/update/apply.ts';
import { type Fetch, fetchSignedManifest } from '../src/core/update/check.ts';
import { downloadUpdate, sha256OfFile } from '../src/core/update/download.ts';
import {
  gateInstall,
  type OsSignature,
  parseMacTeam,
  parseWindowsSignature,
  publisherRule,
  type Run,
} from '../src/core/update/gate.ts';
import { planUpdate } from '../src/core/update/plan.ts';
import {
  emptyUpdateState,
  readUpdateState,
  settleAfterStart,
  type UpdateState,
  writeUpdateState,
} from '../src/core/update/state.ts';
import { desktopReleasePubkey } from '../src/core/update/trust.ts';
import { autoApplyDue, firstCheckDelayMs, nextCheckDelayMs, Updater } from '../src/core/update/updater.ts';
import { trayModel } from '../src/core/tray-model.ts';
import { updateWords, WORDS } from '../src/core/words.ts';

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const SERVER = 'https://guildwise.test';

function file(over: Partial<DesktopFile> = {}, body = 'new-exe'): DesktopFile {
  return {
    name: 'Guildwise-Setup-2.1.0-x64.exe',
    os: 'windows',
    arch: 'x64',
    kind: 'nsis',
    role: 'both',
    size: body.length,
    sha256: sha(body),
    signed: false,
    ...over,
  };
}

function manifest(version = '2.1.0', files: DesktopFile[] = [file()]): DesktopReleaseManifest {
  return { product: 'guildwise-desktop', version, releasedAt: '2026-12-17T00:00:00.000Z', files };
}

/** A server answering the manifest, its signature and files. */
function serverWith(opts: {
  text: string;
  minisig?: string | null;
  paused?: boolean;
  files?: Record<string, string>;
}) {
  const fetchFn: Fetch = async (url) => {
    const name = decodeURIComponent(url.split('/').pop() ?? '');
    let body: string | null = null;
    if (name === 'desktop-manifest.json') body = opts.text;
    else if (name === 'desktop-manifest.json.minisig') body = opts.minisig ?? null;
    else body = opts.files?.[name] ?? null;
    return {
      status: body === null ? 404 : 200,
      headers: { get: (h: string) => (h === 'x-desktop-updates-paused' ? String(!!opts.paused) : null) },
      arrayBuffer: async () => new TextEncoder().encode(body ?? '').buffer as ArrayBuffer,
    };
  };
  return fetchFn;
}

const signed = (
  m: DesktopReleaseManifest,
  trusted = desktopTrustedComment(m.version),
  key: 'test' | 'other' = 'test',
) => {
  const text = JSON.stringify(m);
  return { text, minisig: minisign(text, key, trusted) };
};

describe('the signed manifest check', () => {
  it('accepts a manifest signed with the trusted key and the desktop trusted comment', async () => {
    const r = await fetchSignedManifest(
      SERVER,
      TEST_PUBKEY,
      serverWith({ ...signed(manifest()), paused: true }),
    );
    expect(r).toMatchObject({ ok: true, paused: true });
  });
  it.each([
    ['missing', { minisig: null }, 'missing_signature'],
    ['by another key', { key: 'other' }, 'bad_signature'],
    ['a runner manifest signature (replay)', { trusted: 'guildwise-runner 2.1.0' }, 'bad_signature'],
  ] as const)('refuses a signature that is %s', async (_n, o, reason) => {
    const m = manifest();
    const s = signed(m, 'trusted' in o ? o.trusted : undefined, 'key' in o ? o.key : 'test');
    const r = await fetchSignedManifest(
      SERVER,
      TEST_PUBKEY,
      serverWith({ text: s.text, minisig: 'minisig' in o ? o.minisig : s.minisig }),
    );
    expect(r).toEqual({ ok: false, reason });
  });
  it('refuses a manifest changed after signing, an oversized one and a wrong product', async () => {
    const s = signed(manifest());
    const tampered = s.text.replace('2.1.0', '2.2.0');
    expect(
      await fetchSignedManifest(SERVER, TEST_PUBKEY, serverWith({ text: tampered, minisig: s.minisig })),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    const big = `${s.text}${' '.repeat(70_000)}`;
    expect(
      (await fetchSignedManifest(SERVER, TEST_PUBKEY, serverWith({ text: big, minisig: s.minisig }))).ok,
    ).toBe(false);
    const other = JSON.stringify({ ...manifest(), product: 'guildwise-runner' });
    expect(
      await fetchSignedManifest(
        SERVER,
        TEST_PUBKEY,
        serverWith({ text: other, minisig: minisign(other, 'test', 'guildwise-desktop 2.1.0') }),
      ),
    ).toEqual({ ok: false, reason: 'bad_manifest' });
  });
});

describe('planUpdate', () => {
  const base = { os: 'windows' as const, arch: 'x64' as const, paused: false };
  it('updates only to a newer version with a file for this system', () => {
    expect(planUpdate(manifest('2.1.0'), { ...base, current: '2.0.0' })).toMatchObject({
      kind: 'update',
      version: '2.1.0',
    });
    expect(planUpdate(manifest('2.0.0'), { ...base, current: '2.0.0' })).toEqual({
      kind: 'none',
      why: 'current',
    });
    expect(planUpdate(manifest('1.9.0'), { ...base, current: '2.0.0' })).toEqual({
      kind: 'none',
      why: 'current',
    });
    expect(planUpdate(manifest('2.0.0'), { ...base, current: '2.0.0-test.3' }).kind).toBe('update');
    expect(planUpdate(manifest('2.1.0'), { ...base, current: '2.0.0', paused: true })).toEqual({
      kind: 'none',
      why: 'paused',
    });
    expect(planUpdate(manifest('2.1.0'), { ...base, arch: 'arm64', current: '2.0.0' })).toEqual({
      kind: 'none',
      why: 'no_file',
    });
  });
  it('takes the mac zip on macOS and the installed package kind on Linux', () => {
    const files = [
      file({ name: 'g.dmg', os: 'macos', arch: 'universal', kind: 'dmg', role: 'download' }),
      file({ name: 'g.zip', os: 'macos', arch: 'universal', kind: 'mac-zip', role: 'update' }),
      file({ name: 'g.deb', os: 'linux', kind: 'deb' }),
      file({ name: 'g.rpm', os: 'linux', kind: 'rpm' }),
    ];
    const m = manifest('2.1.0', files);
    expect(planUpdate(m, { os: 'macos', arch: 'universal', current: '2.0.0', paused: false })).toMatchObject({
      file: { name: 'g.zip' },
    });
    expect(
      planUpdate(m, { os: 'linux', arch: 'x64', pkg: 'rpm', current: '2.0.0', paused: false }),
    ).toMatchObject({ file: { name: 'g.rpm' } });
  });
});

describe('downloadUpdate', () => {
  const stream = (body: string) => async () => ({
    status: 200,
    chunks: (async function* () {
      yield Buffer.from(body);
    })(),
  });
  it('keeps a file whose size and sha256 match, and deletes one that does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upd-'));
    const f = file();
    const ok = await downloadUpdate('u', f, dir, '2.1.0', stream('new-exe'));
    expect(ok.ok && readFileSync(ok.path, 'utf8')).toBe('new-exe');
    const bad = await downloadUpdate('u', file({ name: 'b.exe' }), dir, '2.1.0', stream('bad-exe'));
    expect(bad).toEqual({ ok: false, reason: 'sha256' });
    expect(existsSync(join(dir, '2.1.0', 'b.exe.part'))).toBe(false);
    expect(existsSync(join(dir, '2.1.0', 'b.exe'))).toBe(false);
    expect(await downloadUpdate('u', file({ name: 'c.exe' }), dir, '2.1.0', stream('longer-body'))).toEqual({
      ok: false,
      reason: 'size',
    });
  });
});

describe('the install gate', () => {
  const winRun =
    (running: object, next: object): Run =>
    async (cmd) => ({
      code: 0,
      stdout: JSON.stringify(cmd.args[4] === 'running.exe' ? running : next),
      stderr: '',
    });
  const gate = (
    os: 'win32' | 'darwin' | 'linux',
    run: Run,
    sum = sha('new-exe'),
    kind: DesktopFile['kind'] = 'nsis',
  ) =>
    gateInstall({
      os,
      path: 'new',
      running: 'running.exe',
      expected: { sha256: sha('new-exe'), kind },
      sha256: async () => sum,
      run,
    });
  const valid = (s: string) => ({ Status: 'Valid', Subject: s });

  it('refuses a file changed at rest', async () => {
    expect(await gate('win32', winRun({}, {}), sha('other'))).toEqual({ ok: false, reason: 'changed' });
  });
  it('Windows: same publisher passes; another publisher, unsigned or a hash mismatch is refused for a signed app', async () => {
    expect(await gate('win32', winRun(valid('CN=Guildwise'), valid('CN=Guildwise')))).toEqual({ ok: true });
    expect(await gate('win32', winRun(valid('CN=Guildwise'), valid('CN=Evil')))).toEqual({
      ok: false,
      reason: 'publisher',
    });
    expect(await gate('win32', winRun(valid('CN=Guildwise'), { Status: 'NotSigned' }))).toEqual({
      ok: false,
      reason: 'publisher',
    });
    expect(await gate('win32', winRun(valid('CN=Guildwise'), { Status: 'HashMismatch' }))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });
  it('an unsigned test app takes an unsigned update, never an invalid one', async () => {
    expect(await gate('win32', winRun({ Status: 'NotSigned' }, { Status: 'NotSigned' }))).toEqual({
      ok: true,
    });
    expect(await gate('win32', winRun({ Status: 'NotSigned' }, { Status: 'HashMismatch' }))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });
  it('macOS: compares the team and requires spctl for a signed app', async () => {
    const mac =
      (running: string, next: string, spctl = 0): Run =>
      async (cmd) => {
        const app = cmd.args[cmd.args.length - 1];
        if (cmd.args[0] === '-dv')
          return {
            code: 0,
            stdout: '',
            stderr: `TeamIdentifier=${app === 'running.exe' ? running : next}\n`,
          };
        if (cmd.file === '/usr/sbin/spctl') return { code: spctl, stdout: '', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      };
    expect(await gate('darwin', mac('TEAM1', 'TEAM1'), undefined, 'mac-zip')).toEqual({ ok: true });
    expect(await gate('darwin', mac('TEAM1', 'TEAM2'), undefined, 'mac-zip')).toEqual({
      ok: false,
      reason: 'publisher',
    });
    expect(await gate('darwin', mac('TEAM1', 'TEAM1', 3), undefined, 'mac-zip')).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
    expect(await gate('darwin', mac('not set', 'not set'), undefined, 'mac-zip')).toEqual({ ok: true });
  });
  it('Linux: the package must be guildwise', async () => {
    const linux =
      (name: string): Run =>
      async () => ({ code: 0, stdout: `${name}\n`, stderr: '' });
    expect(await gate('linux', linux('guildwise'), undefined, 'deb')).toEqual({ ok: true });
    expect(await gate('linux', linux('evil'), undefined, 'rpm')).toEqual({ ok: false, reason: 'package' });
  });
  it('parses the OS outputs', () => {
    expect(parseWindowsSignature('{"Status":"Valid","Subject":"CN=G"}')).toEqual({
      state: 'signed',
      publisher: 'CN=G',
    });
    expect(parseWindowsSignature('garbage').state).toBe('invalid');
    expect(parseMacTeam('Identifier=x\nTeamIdentifier=ABC123\n')).toBe('ABC123');
    expect(parseMacTeam('TeamIdentifier=not set\n')).toBeNull();
    const signedBy = (p: string): OsSignature => ({ state: 'signed', publisher: p });
    expect(publisherRule({ state: 'unsigned' }, signedBy('x'))).toEqual({ ok: true });
  });
});

describe('the updater', () => {
  function updater(o: {
    body: string;
    minisig?: 'good' | 'bad' | 'none';
    gate?: 'ok' | 'refuse';
    current?: string;
  }) {
    const f = file({}, 'new-exe');
    const m = manifest('2.1.0', [f]);
    const s = signed(m);
    const minisig =
      o.minisig === 'none'
        ? null
        : o.minisig === 'bad'
          ? minisign(s.text, 'other', desktopTrustedComment('2.1.0'))
          : s.minisig;
    let state: UpdateState = emptyUpdateState();
    const dir = mkdtempSync(join(tmpdir(), 'updater-'));
    const gate = vi.fn(async () =>
      o.gate === 'refuse' ? ({ ok: false, reason: 'publisher' } as const) : ({ ok: true } as const),
    );
    const remove = vi.fn(async () => {});
    const u = new Updater({
      server: () => SERVER,
      pubkey: TEST_PUBKEY,
      current: o.current ?? '2.0.0',
      os: 'win32',
      arch: 'x64',
      fetch: serverWith({ text: s.text, minisig }),
      download: (url, file, version) =>
        downloadUpdate(url, file, dir, version, async () => ({
          status: 200,
          chunks: (async function* () {
            yield Buffer.from(o.body);
          })(),
        })),
      gate,
      remove,
      load: async () => state,
      save: async (n) => {
        state = n;
      },
      now: () => new Date('2026-12-17T10:00:00Z'),
    });
    return { u, gate, remove, state: () => state };
  }

  it('finds a newer version, downloads it and is ready', async () => {
    const { u, state } = updater({ body: 'new-exe' });
    expect(await u.check()).toEqual({ state: 'ready', version: '2.1.0' });
    expect(state().ready?.version).toBe('2.1.0');
  });
  it('refuses a manifest with a wrong or missing signature and never downloads or gates', async () => {
    for (const minisig of ['bad', 'none'] as const) {
      const { u, gate, state } = updater({ body: 'new-exe', minisig });
      expect((await u.check()).state).toBe('refused');
      expect(gate).not.toHaveBeenCalled();
      expect(state().ready).toBeNull();
    }
  });
  it('refuses a tampered file before the gate and leaves nothing ready', async () => {
    const { u, gate, state } = updater({ body: 'bad-exe' });
    expect(await u.check()).toEqual({ state: 'refused', version: '2.1.0', reason: 'sha256' });
    expect(gate).not.toHaveBeenCalled();
    expect(state().ready).toBeNull();
    expect(state().refused).toMatchObject({ version: '2.1.0' });
  });
  it('a gate refusal deletes the file, records it and does not try the same file again', async () => {
    const { u, remove, state, gate } = updater({ body: 'new-exe', gate: 'refuse' });
    expect(await u.check()).toEqual({ state: 'refused', version: '2.1.0', reason: 'publisher' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(state().ready).toBeNull();
    await u.check();
    expect(gate).toHaveBeenCalledTimes(1);
  });
  it('does nothing when already current, and nothing at all without a trusted key', async () => {
    expect(await updater({ body: 'new-exe', current: '2.1.0' }).u.check()).toEqual({
      state: 'idle',
      paused: false,
    });
    const off = new Updater({ pubkey: null, server: () => SERVER } as unknown as ConstructorParameters<
      typeof Updater
    >[0]);
    expect(await off.check()).toEqual({ state: 'unmanaged' });
  });
  it('shares one check between concurrent calls', async () => {
    const { u } = updater({ body: 'new-exe' });
    const [a, b] = [u.check(), u.check()];
    expect(a).toBe(b);
    await a;
  });
});

describe('update state, apply plans, trust and timing', () => {
  it('round-trips the state and settles after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-'));
    const s = { ...emptyUpdateState(), applying: { from: '2.0.0', to: '2.1.0' } };
    await writeUpdateState(dir, s);
    expect(await readUpdateState(dir)).toEqual(s);
    const now = new Date('2026-12-17T00:00:00Z');
    expect(settleAfterStart(s, '2.1.0', now).appliedAt).toEqual({ version: '2.1.0', at: now.toISOString() });
    expect(settleAfterStart(s, '2.0.0', now).failed).toEqual({ version: '2.1.0', reason: 'not_applied' });
  });
  it('builds exact apply commands', () => {
    expect(windowsApply('C:\\u\\g.exe')).toEqual({
      kind: 'spawn-and-quit',
      command: { file: 'C:\\u\\g.exe', args: ['/S', '--updated', '--force-run'] },
    });
    expect(linuxApply('deb', '/tmp/x/g.deb').command).toEqual({
      file: '/usr/bin/apt-get',
      args: ['install', '-y', '--no-install-recommends', '/tmp/x/g.deb'],
    });
    expect(linuxApply('rpm', '/tmp/x/g.rpm').command).toEqual({
      file: '/usr/bin/dnf',
      args: ['install', '-y', '/tmp/x/g.rpm'],
    });
    const mac = macApply(42, '/Applications/Guildwise.app', '/tmp/n/Guildwise.app', '/tmp/b');
    expect(mac.command.args).toEqual([
      '-c',
      MAC_SWAP_SCRIPT,
      'sh',
      '42',
      '/Applications/Guildwise.app',
      '/tmp/n/Guildwise.app',
      '/tmp/b',
    ]);
    expect(MAC_SWAP_SCRIPT).not.toContain('Guildwise.app');
  });
  it('trusts the built key, else the official one, and nothing while it is the placeholder', () => {
    expect(desktopReleasePubkey(TEST_PUBKEY, 'PLACEHOLDER')).toBe(TEST_PUBKEY);
    expect(desktopReleasePubkey('', 'PLACEHOLDER')).toBeNull();
    expect(desktopReleasePubkey(undefined, TEST_PUBKEY)).toBe(TEST_PUBKEY);
  });
  it('applies automatically only after a day, hidden and idle; checks on a jittered schedule', () => {
    const now = new Date('2026-12-18T10:00:00Z');
    expect(autoApplyDue({ since: '2026-12-17T09:00:00Z' }, now, true, false)).toBe(true);
    expect(autoApplyDue({ since: '2026-12-17T11:00:00Z' }, now, true, false)).toBe(false);
    expect(autoApplyDue({ since: '2026-12-17T09:00:00Z' }, now, false, false)).toBe(false);
    expect(autoApplyDue({ since: '2026-12-17T09:00:00Z' }, now, true, true)).toBe(false);
    expect(firstCheckDelayMs(0)).toBe(60_000);
    expect(firstCheckDelayMs(0.999)).toBeLessThanOrEqual(600_000);
    expect(nextCheckDelayMs(0)).toBe(Math.round(6 * 3600_000 * 0.9));
  });
  it('shows Restart to update in the tray when ready, and the update words', () => {
    const running = { state: 'running' } as Parameters<typeof trayModel>[0];
    expect(trayModel(running).items.some((i) => i.action === 'update')).toBe(false);
    expect(trayModel(running, true).items.find((i) => i.action === 'update')?.label).toBe(
      WORDS.restartToUpdate,
    );
    expect(updateWords.about('2.0.0')).toBe('Guildwise app 2.0.0, updates itself');
    expect(updateWords.refused('2.0.0')).toContain('keeps running version 2.0.0');
  });
  it('the package version is a release version', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as {
      version: string;
    };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    expect(sha256OfFile).toBeTypeOf('function');
  });
});
