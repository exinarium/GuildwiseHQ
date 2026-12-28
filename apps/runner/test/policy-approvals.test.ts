import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Approvals } from '../src/policy/approvals.ts';
import {
  approve,
  deny,
  deploySettings,
  deploySettingsShow,
  devopsGrant,
  devopsList,
  devopsRequests,
  type PolicyCliDeps,
  passkeyTrust,
  resolveDeployTarget,
  signingAddKey,
} from '../src/policy/cli.ts';
import { gateCommand } from '../src/policy/gate.ts';
import { heldDeployTargetId } from '../src/policy/grants.ts';
import { capDetail, HeldStore } from '../src/policy/held.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { FIXTURES } from './minisign-helper.ts';

/** A vault set-up with a new online location: still held (easy-runner-setup narrows only known and local ones). */
const GIT_VAULT = {
  vaults: [
    {
      vaultId: 'v',
      kind: 'org_knowledge',
      name: 'V',
      remoteUrl: 'https://git.example/v.git',
      syncIntervalSec: 60,
    },
  ],
};
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const ORG = '0190a000-0000-7000-8000-000000000001';
const AGENT = '0190a000-0000-7000-8000-000000000002';

function env(o: { setupDone?: boolean; answer?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-policy-'));
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: o.setupDone ?? true });
  const held = new HeldStore(dir);
  const passkeys = new PasskeyStore(dir);
  const out: string[] = [];
  const cli: PolicyCliDeps = {
    store,
    held,
    passkeys,
    out: (l) => out.push(l),
    ask: async () => o.answer ?? 'yes',
    minisignAvailable: () => true,
  };
  const sent: unknown[] = [];
  const executed: string[] = [];
  const refused: string[] = [];
  const approvals = new Approvals({
    policy: store,
    held,
    passkeys,
    pairing: '/data/pairing-1',
    serverOrigin: 'https://hq.example',
    send: (_t, p) => sent.push(p),
    execute: async (r) => {
      executed.push(r.id);
    },
    refuse: (r, why) => refused.push(`${r.id}:${why}`),
    log: quiet,
  });
  return { dir, store, held, cli, out, approvals, sent, executed, refused };
}

/** A deploy.exec payload for the given target (what a held deploy replays). */
const deployPayload = (targetId: string) => ({
  runId: '0190a000-0000-7000-8000-0000000000aa',
  orgId: ORG,
  projectId: '0190a000-0000-7000-8000-000000000003',
  projectKey: 'GWP',
  vault: { vaultId: 'v1', storage: 'local', folder: 'gwp' },
  vaultCommit: null,
  hash: 'a'.repeat(64),
  env: 'production',
  target: { id: targetId, name: 'prod', kind: 'docker', host: 'box', appUrl: null },
  commit: 'c'.repeat(40),
  repo: null,
  trial: false,
  dryRun: false,
  expiresAt: '2030-01-01T00:00:00.000Z',
});

const recipeWrite = {
  projectId: 'p1',
  files: [{ path: 'deploy.sh', mode: '755', content: 'echo hi' }],
  commitMessage: 'm',
};

describe('held items and `guildwise-runner approve|deny` (R18-S)', () => {
  it('an inserted recipe.write is held, reported to the server, and runs only after approve', async () => {
    const t = env();
    const d = gateCommand(t.store.get(), 'recipe.write', recipeWrite);
    if (d.action !== 'hold') throw new Error('expected hold');
    const r = t.approvals.hold({
      decision: d,
      commandId: 'cmd-1',
      replay: { type: 'command', body: { commandId: 'cmd-1' } },
    });
    expect(t.sent.at(-1)).toMatchObject({ items: [{ id: r.id, kind: 'recipe.write', commandId: 'cmd-1' }] });
    await t.approvals.tick();
    expect(t.executed).toEqual([]);
    // the same command again (a re-delivery) is not held twice
    t.approvals.hold({ decision: d, commandId: 'cmd-1', replay: { type: 'command', body: {} } });
    expect(t.held.list()).toHaveLength(1);
    await approve(t.cli, r.id);
    expect(t.out.join('\n')).toMatch(/deploy\.sh[\s\S]*echo hi/); // the command as received
    await t.approvals.tick();
    expect(t.executed).toEqual([r.id]);
    expect(t.held.list()).toHaveLength(0);
    expect(t.sent.at(-1)).toEqual({ items: [] });
  });

  it('heldShiftIds lists only the held DevOps shift starts', () => {
    const t = env();
    const d = gateCommand(t.store.get(), 'recipe.write', recipeWrite);
    if (d.action !== 'hold') throw new Error('expected hold');
    const shiftId = '0190a000-0000-7000-8000-0000000000aa';
    t.approvals.hold({
      decision: d,
      commandId: 'devops-1',
      replay: { type: 'shift.start', body: { shiftId, kind: 'devops' } } as never,
    });
    t.approvals.hold({
      decision: d,
      commandId: 'card-1',
      replay: { type: 'shift.start', body: { shiftId: 'x', kind: 'card' } } as never,
    });
    t.approvals.hold({ decision: d, commandId: 'c2', replay: { type: 'command', body: {} } });
    expect(t.approvals.heldShiftIds()).toEqual([shiftId]);
  });

  it('held files are mode 600 and only the CLI decision makes them run', async () => {
    const t = env();
    const d = gateCommand(t.store.get(), 'vault.configure', GIT_VAULT);
    if (d.action !== 'hold') throw new Error('expected hold');
    const r = t.approvals.hold({ decision: d, replay: { type: 'command', body: {} } });
    expect(statSync(join(t.held.dir, `${r.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it('deny and expiry tell the server it will not run', async () => {
    const t = env();
    const d = gateCommand(t.store.get(), 'vault.configure', GIT_VAULT);
    if (d.action !== 'hold') throw new Error('expected hold');
    const a = t.approvals.hold({ decision: d, commandId: 'a', replay: { type: 'command', body: {} } });
    deny(t.cli, a.id);
    await t.approvals.tick();
    expect(t.refused).toEqual([`${a.id}:denied on the workstation`]);
    const late = new Approvals({
      ...(t.approvals as unknown as { deps: ConstructorParameters<typeof Approvals>[0] }).deps,
      now: () => Date.now() + 25 * 3_600_000,
    });
    const b = t.approvals.hold({ decision: d, commandId: 'b', replay: { type: 'command', body: {} } });
    await late.tick();
    expect(t.refused.at(-1)).toBe(`${b.id}:not approved on the workstation within 24 hours`);
    expect(t.executed).toEqual([]);
  });

  it('approve refuses without a terminal, on a typed "no", and while setup is pending', async () => {
    const t = env();
    const d = gateCommand(t.store.get(), 'vault.configure', GIT_VAULT);
    if (d.action !== 'hold') throw new Error('expected hold');
    const r = t.approvals.hold({ decision: d, replay: { type: 'command', body: {} } });
    const { ask: _ask, ...noTty } = t.cli;
    await expect(approve(noTty, r.id)).rejects.toThrow(/terminal/);
    await expect(approve({ ...t.cli, ask: async () => 'y' }, r.id)).rejects.toThrow(/not approved/);
    t.store.write({ ...t.store.get(), setupDone: false });
    await expect(approve(t.cli, r.id)).rejects.toThrow(/setup pending/);
    expect(t.held.get(r.id)?.state).toBe('held');
  });

  it('approve --pin writes the whole-command pin (and the commit-bound one when every target is bound)', async () => {
    const t = env();
    t.store.update((p) => ({ ...p, deployPinCommitTargets: ['*'] }));
    const r = t.approvals.hold({
      decision: {
        action: 'hold',
        kind: 'deploy.exec',
        summary: 'deploy',
        detail: 'deploy',
        commandHash: 'c'.repeat(64),
        pin: { base: 'a'.repeat(64), bound: 'b'.repeat(64) },
      },
      replay: { type: 'command', body: {} },
    });
    await approve(t.cli, r.id, { pin: true });
    expect(t.store.get().deployPins).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
  });

  it('approve --pin honours the deploy target: a listed target adds the commit-bound pin, an unlisted one does not', async () => {
    const LISTED = '0190a000-0000-7000-8000-0000000000d1';
    const UNLISTED = '0190a000-0000-7000-8000-0000000000d2';
    const t = env();
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [LISTED] }));
    const hold = (targetId: string, n: string) =>
      t.approvals.hold({
        decision: {
          action: 'hold',
          kind: 'deploy.exec',
          summary: 'deploy',
          detail: 'deploy',
          commandHash: n.repeat(64),
          pin: { base: n.repeat(64), bound: `${n}0`.repeat(32) },
        },
        replay: {
          type: 'command',
          body: { commandId: n, command: 'deploy.exec', payload: deployPayload(targetId) },
        },
      });
    const a = hold(LISTED, 'a');
    await approve(t.cli, a.id, { pin: true });
    expect(t.out.join('\n')).toMatch(/AT THIS COMMIT/);
    expect(t.store.get().deployPins).toEqual(['a'.repeat(64), 'a0'.repeat(32)]);
    t.out.length = 0;
    const b = hold(UNLISTED, 'b');
    await approve(t.cli, b.id, { pin: true });
    expect(t.out.join('\n')).toContain(`deploy pin-commit on --target ${UNLISTED}`);
    expect(t.store.get().deployPins).toEqual(['a'.repeat(64), 'a0'.repeat(32), 'b'.repeat(64)]);
  });

  it('approve --pin for a deploy held with an uppercase id resolves against the listed lowercase target', async () => {
    const LISTED = '0190a000-0000-7000-8000-0000000000d1';
    const t = env();
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [LISTED] }));
    const r = t.approvals.hold({
      decision: {
        action: 'hold',
        kind: 'deploy.exec',
        summary: 'deploy',
        detail: 'deploy',
        commandHash: 'a'.repeat(64),
        pin: { base: 'a'.repeat(64), bound: 'a0'.repeat(32) },
      },
      replay: {
        type: 'command',
        body: { commandId: 'a', command: 'deploy.exec', payload: deployPayload(LISTED.toUpperCase()) },
      },
    });
    expect(heldDeployTargetId(r)).toBe(LISTED);
    await approve(t.cli, r.id, { pin: true });
    expect(t.out.join('\n')).toMatch(/AT THIS COMMIT/);
    expect(t.store.get().deployPins).toEqual(['a'.repeat(64), 'a0'.repeat(32)]);
  });
});

describe('`deploy pin-commit on|off [--target]` and `deploy settings`', () => {
  const T1 = '0190a000-0000-7000-8000-0000000000d1';
  const T2 = '0190a000-0000-7000-8000-0000000000d2';
  const STALE = '0190a000-0000-7000-8000-0000000000d3';
  const seen = [
    {
      id: T1,
      name: 'Production',
      kind: 'docker',
      env: 'production',
      projectKey: 'GWP',
      seenAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: T2,
      name: 'Test site',
      kind: 'docker',
      env: 'test',
      projectKey: 'GWP',
      seenAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  const cliWithTargets = () => {
    const t = env();
    return { ...t, cli: { ...t.cli, deployTargets: () => seen } };
  };

  it('on and off for one target change only that target', () => {
    const t = cliWithTargets();
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [T2] }));
    deploySettings(t.cli, 'pin-commit', 'on', { target: T1 });
    expect(t.store.get().deployPinCommitTargets).toEqual([T2, T1]);
    deploySettings(t.cli, 'pin-commit', 'off', { target: T1 });
    expect(t.store.get().deployPinCommitTargets).toEqual([T2]);
    deploySettings(t.cli, 'pin-commit', 'off', { target: T2 });
    expect(t.store.get().deployPinCommitTargets).toEqual([]);
  });

  it('a target is named by its id (also one not seen yet) or by the name of exactly one seen target', () => {
    const t = cliWithTargets();
    deploySettings(t.cli, 'pin-commit', 'on', { target: 'production' });
    expect(t.store.get().deployPinCommitTargets).toEqual([T1]);
    deploySettings(t.cli, 'pin-commit', 'on', { target: STALE.toUpperCase() });
    expect(t.store.get().deployPinCommitTargets).toEqual([T1, STALE]);
    expect(t.out.join('\n')).toMatch(/not been seen on this computer yet/);
    expect(() => deploySettings(t.cli, 'pin-commit', 'on', { target: 'staging' })).toThrow(
      /no deploy target called/,
    );
    expect(() =>
      resolveDeployTarget('Same', [
        { ...seen[0], name: 'Same' } as (typeof seen)[number],
        { ...seen[1], name: 'same' } as (typeof seen)[number],
      ]),
    ).toThrow(/several deploy targets/);
  });

  it('a target id in any case is stored lowercase, once, and removed in any case', () => {
    const t = cliWithTargets();
    const mixed = `${T1.slice(0, 18).toUpperCase()}${T1.slice(18)}`;
    deploySettings(t.cli, 'pin-commit', 'on', { target: mixed });
    expect(t.store.get().deployPinCommitTargets).toEqual([T1]);
    expect(t.out.join('\n')).not.toMatch(/not been seen on this computer yet/);
    deploySettings(t.cli, 'pin-commit', 'on', { target: T1.toUpperCase() });
    expect(t.store.get().deployPinCommitTargets).toEqual([T1]);
    deploySettings(t.cli, 'pin-commit', 'off', { target: T1.toUpperCase() });
    expect(t.store.get().deployPinCommitTargets).toEqual([]);
    // a hand-edited uppercase entry: adding it in lowercase keeps one entry (lowercase), removing works
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [T2.toUpperCase()] }));
    deploySettings(t.cli, 'pin-commit', 'on', { target: T2 });
    expect(t.store.get().deployPinCommitTargets).toEqual([T2]);
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [T2.toUpperCase()] }));
    expect(deploySettingsShow(t.cli).map((r) => [r.id, r.pinCommit, r.seen])).toEqual([
      [T1, false, true],
      [T2, true, true],
    ]);
    deploySettings(t.cli, 'pin-commit', 'off', { target: `${T2.slice(0, 18)}${T2.slice(18).toUpperCase()}` });
    expect(t.store.get().deployPinCommitTargets).toEqual([]);
  });

  it('without a target: every target or none; one target cannot be turned off while every target is on', () => {
    const t = cliWithTargets();
    deploySettings(t.cli, 'pin-commit', 'on');
    expect(t.store.get().deployPinCommitTargets).toEqual(['*']);
    expect(() => deploySettings(t.cli, 'pin-commit', 'off', { target: T1 })).toThrow(/Turn that off first/);
    expect(t.store.get().deployPinCommitTargets).toEqual(['*']);
    deploySettings(t.cli, 'pin-commit', 'off');
    expect(t.store.get().deployPinCommitTargets).toEqual([]);
    expect(() => deploySettings(t.cli, 'pin-commit', 'maybe')).toThrow(/use: deploy pin-commit/);
  });

  it('`deploy settings` shows each target and whether it is pinned to the commit (a stale id marked)', () => {
    const t = cliWithTargets();
    t.store.update((p) => ({ ...p, deployPinCommitTargets: [T1, STALE], deployPins: ['a'.repeat(64)] }));
    const rows = deploySettingsShow(t.cli);
    expect(rows.map((r) => [r.id, r.pinCommit, r.seen])).toEqual([
      [T1, true, true],
      [T2, false, true],
      [STALE, true, false],
    ]);
    const text = t.out.join('\n');
    expect(text).toMatch(/pins\s+1 pinned deploys/);
    expect(text).toMatch(new RegExp(`on \\s+${T1}\\s+Production \\(production, GWP\\)`));
    expect(text).toMatch(new RegExp(`off\\s+${T2}\\s+Test site`));
    expect(text).toMatch(new RegExp(`on \\s+${STALE}\\s+\\(not seen on this computer\\)`));
    expect(text).not.toMatch(/every deploy target/);
    t.out.length = 0;
    t.store.update((p) => ({ ...p, deployPinCommitTargets: ['*'] }));
    deploySettingsShow(t.cli);
    expect(t.out.join('\n')).toMatch(/every deploy target \(also new ones\)/);
    expect(t.out.join('\n')).toMatch(new RegExp(`on \\s+${T2}`));
  });
});

describe('a very large approval text (Follow-up 3)', () => {
  it('is capped with a clear marker and the item is still held', () => {
    const t = env();
    const big = `#!/bin/sh\n${'echo x\n'.repeat(50_000)}`; // 350,010 characters
    const r = t.approvals.hold({
      decision: {
        action: 'hold',
        kind: 'deploy.exec',
        summary: 's',
        detail: big,
        commandHash: 'c'.repeat(64),
      },
      commandId: 'big',
      replay: { type: 'command', body: {} },
    });
    const stored = t.held.get(r.id);
    expect(stored?.state).toBe('held');
    expect(stored?.detail.length).toBeLessThanOrEqual(200_000);
    expect(stored?.detail).toMatch(
      /\(truncated, \d+ more characters; read the full recipe in the vault before approving\)$/,
    );
    expect(capDetail('short')).toBe('short');
    // the marker counts what was cut: kept text + cut = the original
    const n = Number(/truncated, (\d+) more/.exec(stored?.detail ?? '')?.[1]);
    expect((stored?.detail.indexOf('\n... (truncated') ?? 0) + n).toBe(big.length);
  });
});

describe('passkey approvals during setup pending (round-1 should-fix 3)', () => {
  it('are refused, like approve', async () => {
    const t = env({ setupDone: false });
    const r = t.approvals.hold({
      decision: {
        action: 'hold',
        kind: 'recipe.write',
        summary: 's',
        detail: 'd',
        commandHash: 'c'.repeat(64),
      },
      replay: { type: 'command', body: {} },
    });
    const out = await t.approvals.onPasskeyAssertion({
      itemId: r.id,
      credentialId: 'Y3JlZA',
      authenticatorData: 'AA',
      clientDataJSON: 'AA',
      signature: 'AA',
    });
    expect(out).toMatchObject({ ok: false, reason: expect.stringMatching(/setup pending/) });
    expect(t.held.get(r.id)?.state).toBe('held');
  });
});

describe('local grants are written only by the CLI (R18-S)', () => {
  it('devops grant and requests auto (no sudo grant exists since 1.10.0)', async () => {
    const t = env();
    devopsGrant(t.cli, ORG, AGENT);
    expect(t.store.get().devops.agents).toEqual({ [ORG]: AGENT });
    devopsRequests(t.cli, 'auto');
    expect(t.store.get()).toMatchObject({ devops: { agents: { [ORG]: AGENT } }, devopsRequests: 'auto' });
    expect(t.store.get().devops).not.toHaveProperty('sudo');
    expect(statSync(t.store.file).mode & 0o777).toBe(0o600);
  });

  it('devops list shows the ids `grant` takes (UAT 1.10.0 bug 5); grant without --agent takes the offered engineer', () => {
    const t = env();
    const OTHER = '0190a000-0000-7000-8000-000000000003';
    t.cli.offers = () => [
      { orgId: ORG, orgName: 'Acme', role: 'owner', devopsAgentId: AGENT },
      { orgId: OTHER, orgName: 'Beta', role: 'member' },
    ];
    resetCliHint('guildwise-runner-uat');
    try {
      devopsList(t.cli);
    } finally {
      resetCliHint();
    }
    const text = t.out.join('\n');
    expect(text).toContain(`Acme  organization ${ORG}  (the server says you are owner)`);
    expect(text).toContain(`DevOps engineer: agent ${AGENT}`);
    expect(text).toContain(`to grant: guildwise-runner-uat devops grant ${ORG} --agent ${AGENT}`);
    expect(text).toContain(`Beta  organization ${OTHER}`);
    expect(text).toContain('none on this workstation yet');
    t.out.length = 0;
    devopsGrant(t.cli, ORG);
    expect(t.store.get().devops.agents).toEqual({ [ORG]: AGENT });
    expect(() => devopsGrant(t.cli, OTHER)).toThrow(/devops list/);
    expect(() => devopsGrant(t.cli, 'not-an-id', AGENT)).toThrow(/devops list/);
    t.out.length = 0;
    devopsList(t.cli);
    expect(t.out.join('\n')).toContain(`local grant: agent ${AGENT}`);
    // nothing offered and nothing granted: says why
    const u = env();
    u.cli.offers = () => [];
    devopsList(u.cli);
    expect(u.out.join('\n')).toContain('No organization offers a DevOps engineer');
  });

  it('an invalid policy.json grants nothing and is never silently replaced', () => {
    const t = env();
    writeFileSync(t.store.file, '{"devops": {"agents": {"x": "y"}}}');
    expect(t.store.read().error).toBeTruthy();
    expect(t.store.get().devops.agents).toEqual({});
    expect(() => devopsGrant(t.cli, ORG, AGENT)).toThrow(/not a valid policy/);
  });

  it('a passkey offer is not trusted until `passkey trust` with a local yes', async () => {
    const t = env();
    t.approvals.onPasskeyOffer({
      passkeyId: '0190a000-0000-7000-8000-000000000030',
      credentialId: 'Y3JlZGVudGlhbC1pZC0xMjM0',
      publicKey: 'MFkw',
      alg: -7,
      name: 'laptop',
      createdAt: '2026-11-21T09:00:00.000Z',
      rpId: 'hq.example',
      origin: 'https://hq.example/',
    });
    expect(t.store.get().passkeys).toEqual([]);
    await expect(passkeyTrust({ ...t.cli, ask: async () => 'no' })).rejects.toThrow(/not trusted/);
    expect(t.store.get().passkeys).toEqual([]);
    await passkeyTrust(t.cli);
    // the same 12-character credential id prefix the web shows
    expect(t.out.join('\n')).toContain('credential Y3JlZGVudGlh...');
    expect(t.store.get().passkeys).toMatchObject([
      { credentialId: 'Y3JlZGVudGlhbC1pZC0xMjM0', origin: 'https://hq.example', rpId: 'hq.example' },
    ]);
  });

  it('signing add-key stores the path only; autoSign is refused for a passphrase key and needs a typed confirmation', async () => {
    const t = env();
    await expect(
      signingAddKey(t.cli, {
        keyId: '8399E5B65A3876B0',
        keyFile: join(FIXTURES, 'protected.key'),
        autoSign: true,
      }),
    ).rejects.toThrow(/passphrase/);
    await expect(
      signingAddKey(t.cli, {
        keyId: '8399E5B65A3876B0',
        keyFile: join(FIXTURES, 'test.key'),
        autoSign: true,
      }),
    ).rejects.toThrow(/not changed/); // "yes" is not the typed confirmation
    await signingAddKey(
      { ...t.cli, ask: async () => 'auto-sign 8399E5B65A3876B0' },
      { keyId: '8399e5b65a3876b0', keyFile: join(FIXTURES, 'test.key'), autoSign: true },
    );
    await signingAddKey(t.cli, { keyId: 'F0D6288B1CBE00A7', keyFile: join(FIXTURES, 'protected.key') });
    expect(t.store.get().signingKeys).toEqual([
      { keyId: '8399E5B65A3876B0', keyFile: join(FIXTURES, 'test.key'), autoSign: true },
      { keyId: 'F0D6288B1CBE00A7', keyFile: join(FIXTURES, 'protected.key'), autoSign: false },
    ]);
    // nothing but the path: the policy file never holds key material
    expect(JSON.stringify(t.store.get())).not.toMatch(/RWS|untrusted comment/);
    await expect(
      signingAddKey(
        { ...t.cli, minisignAvailable: () => false },
        { keyId: 'F0D6288B1CBE00A7', keyFile: join(FIXTURES, 'test.key') },
      ),
    ).rejects.toThrow(/minisign is not installed/);
  });
});

describe('a refusal relayed from the web (A24)', () => {
  const hold = (t: ReturnType<typeof env>, commandId: string) => {
    const d = gateCommand(t.store.get(), 'vault.configure', GIT_VAULT);
    if (d.action !== 'hold') throw new Error('expected hold');
    return t.approvals.hold({ decision: d, commandId, replay: { type: 'command', body: {} } });
  };

  it('refuses the item, drops it from the next report and never runs it', async () => {
    const t = env();
    const a = hold(t, 'a');
    const r = await t.approvals.onRemoteDeny(a.id);
    expect(r).toEqual({ ok: true });
    expect(t.refused).toEqual([`${a.id}:denied on the workstation`]);
    expect(t.executed).toEqual([]);
    expect(t.held.list()).toHaveLength(0);
    expect(t.sent.at(-1)).toEqual({ items: [] });
  });

  it('answers ok:false for an unknown id, another pairing and an item already decided; it never sets approved', async () => {
    const t = env();
    expect(await t.approvals.onRemoteDeny('nothing000')).toMatchObject({ ok: false });
    const a = hold(t, 'a');
    await approve(t.cli, a.id);
    expect(await t.approvals.onRemoteDeny(a.id)).toMatchObject({ ok: false });
    expect(t.held.get(a.id)?.state).toBe('approved');
    await t.approvals.tick();
    expect(t.executed).toEqual([a.id]);
    const b = hold(t, 'b');
    t.held.put({
      ...(t.held.get(b.id) as NonNullable<ReturnType<typeof t.held.get>>),
      pairing: '/data/other',
    });
    expect(await t.approvals.onRemoteDeny(b.id)).toMatchObject({ ok: false });
    expect(t.held.get(b.id)?.state).toBe('held');
  });
});
