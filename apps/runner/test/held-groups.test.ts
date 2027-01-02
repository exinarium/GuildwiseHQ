import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalRequestCode, type HeldItem, HeldItemSchema } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { Approvals, requestHashOf } from '../src/policy/approvals.ts';
import { approve, deny, type PolicyCliDeps, pendingList } from '../src/policy/cli.ts';
import { sha256Hex } from '../src/policy/deploy-pin.ts';
import {
  GROUP_ID,
  groupHash,
  type HeldRecord,
  HeldStore,
  HeldVersionMismatch,
  heldAction,
  heldVersion,
} from '../src/policy/held.ts';
import { groupDetail, groupFor, groupKeyOf, groupSummary, groupsOf } from '../src/policy/held-groups.ts';
import { PasskeyStore } from '../src/policy/passkey-store.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { applyChange, buildState, type WindowContext } from '../src/window/api.ts';
import { readAudit } from '../src/window/audit.ts';

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const PAIRING = '/data/pairing-1';
const PROJECT = '0190a000-0000-7000-8000-0000000000aa';
const REQUEST = '0190a000-0000-7000-8000-0000000000bb';
const REMOTE = 'github.com/acme/app';
const H = (s: string) => sha256Hex(s);

function env(o: { setupDone?: boolean; answer?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aom-groups-'));
  const store = new PolicyStore(dir);
  store.write({ ...store.get(), setupDone: o.setupDone ?? true });
  const held = new HeldStore(dir);
  const passkeys = new PasskeyStore(dir);
  const sent: Array<{ items: HeldItem[] }> = [];
  const executed: string[] = [];
  const refused: string[] = [];
  const auditLines: Array<{ action: string; target: string; after?: unknown }> = [];
  const out: string[] = [];
  let clock = Date.now();
  const approvals = new Approvals({
    policy: store,
    held,
    passkeys,
    pairing: PAIRING,
    serverOrigin: 'https://hq.example',
    send: (_t, p) => sent.push(p),
    execute: async (r) => {
      executed.push(r.id);
    },
    refuse: (r, why) => refused.push(`${r.id}:${why}`),
    log: quiet,
    cli: 'guildwise-runner',
    // one second between holds, so "oldest first" is a fixed order
    now: () => {
      clock += 1000;
      return clock;
    },
  });
  const cli: PolicyCliDeps = {
    store,
    held,
    passkeys,
    out: (l) => out.push(l),
    ask: async () => o.answer ?? 'yes',
    audit: (e) => auditLines.push(e),
  };
  return { dir, store, held, approvals, sent, executed, refused, cli, out, auditLines };
}
type Env = ReturnType<typeof env>;

const envEnsure = (commandId: string, extra: Record<string, unknown> = {}) => ({
  type: 'command',
  body: {
    command: 'env.ensure',
    payload: {
      requestId: commandId,
      projectId: PROJECT,
      repos: [{ repoId: commandId, name: 'App', remoteUrlNormalized: REMOTE }],
      access: { allowInstall: true },
      ...extra,
    },
  },
});

function holdEnv(a: Env, commandId: string, actions = [toolAction('22.23.5'), depsAction('aaa')]) {
  return a.approvals.hold({
    decision: {
      action: 'hold',
      kind: 'env.ensure',
      summary: 'prepare the environment',
      detail: 'installs: yes',
      commandHash: H(commandId),
    },
    commandId,
    replay: envEnsure(commandId),
    actions,
    ranWithout: ['App cloned at ~/code/app'],
  });
}

function holdRecipe(a: Env, projectId = PROJECT) {
  return a.approvals.hold({
    decision: {
      action: 'hold',
      kind: 'test.recipe_egress',
      summary: 'internet for the test services of APP',
      detail: 'text',
      commandHash: H(`recipe${projectId}`),
    },
    replay: { type: 'test.recipe', body: { projectId, text: 'x', digests: [] } },
  });
}

function holdShift(a: Env, remote = REMOTE, requestId = REQUEST) {
  return a.approvals.hold({
    decision: {
      action: 'hold',
      kind: 'devops.task',
      summary: 'DevOps task for Dev: Clone the repos',
      detail: 'outside the box',
      commandHash: H(`shift${requestId}`),
    },
    requestKey: `devops:${requestId}`,
    replay: {
      type: 'shift.start',
      body: {
        shiftId: '0190a000-0000-7000-8000-0000000000cc',
        kind: 'devops',
        devops: { requestId, card: { title: 'Clone', remoteUrlNormalized: remote } },
      },
    },
  });
}

function holdDeploy(a: Env) {
  return a.approvals.hold({
    decision: { action: 'hold', kind: 'deploy.exec', summary: 'deploy', detail: 'd', commandHash: H('dep') },
    commandId: 'dep-1',
    replay: { type: 'command', body: { command: 'deploy.exec', payload: { projectId: PROJECT } } },
  });
}

const toolAction = (version: string) =>
  heldAction('tool.install', `install Node.js ${version} (checksum-verified download)`, {
    tool: 'node',
    name: 'Node.js',
    version,
    url: `https://nodejs.org/dist/v${version}/node.tar.xz`,
    checksum: `sha256:${H(version)}`,
  });
const depsAction = (lock: string) =>
  heldAction('deps.install', 'install dependencies of App (pnpm install --frozen-lockfile)', {
    repo: REMOTE,
    dir: '.',
    command: 'pnpm install --frozen-lockfile',
    lockfile: `pnpm-lock.yaml sha256:${H(lock)}`,
  });

const shownOf = (a: Env, gid: string) => {
  const g = groupsOf(a.held.list(), PAIRING).groups.find((x) => x.id === gid);
  if (!g) throw new Error('no group');
  return {
    hash: g.hash,
    members: g.members.map((m) => ({ id: m.id, version: m.version ?? heldVersion(m) })),
  };
};

describe('groupKeyOf', () => {
  it('keys environment checks and test internet by project, DevOps runs by request, and never groups deploys', () => {
    expect(groupKeyOf({ kind: 'env.ensure', replay: envEnsure('c1') })).toBe(`env:${PROJECT}`);
    expect(groupKeyOf({ kind: 'x', replay: { type: 'test.recipe', body: { projectId: PROJECT } } })).toBe(
      `env:${PROJECT}`,
    );
    expect(
      groupKeyOf({
        kind: 'devops.task',
        replay: { type: 'shift.start', body: { devops: { requestId: REQUEST } } },
      }),
    ).toBe(`devops:${REQUEST}`);
    for (const command of ['deploy.exec', 'recipe.write', 'vault.configure', 'release.sign'])
      expect(
        groupKeyOf({ kind: command, replay: { type: 'command', body: { command, payload: {} } } }),
      ).toBeNull();
    expect(groupKeyOf({ kind: 'chat', replay: { type: 'chat.start', body: {} } })).toBeNull();
  });

  it('a DevOps run joins an environment group only when its card repository is one the check prepares', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const match = {
      kind: 'devops.task',
      replay: {
        type: 'shift.start',
        body: { devops: { requestId: REQUEST, card: { remoteUrlNormalized: REMOTE } } },
      },
    };
    expect(groupFor(match, a.held.list())?.id).toBe(e.group?.id);
    const other = {
      kind: 'devops.task',
      replay: {
        type: 'shift.start',
        body: { devops: { requestId: REQUEST, card: { remoteUrlNormalized: 'github.com/acme/other' } } },
      },
    };
    expect(groupFor(other, a.held.list())).toBeNull();
  });
});

describe('Approvals.hold grouping', () => {
  it('a newer check of the same project replaces the older held one, which is refused', () => {
    const a = env();
    const first = holdEnv(a, 'c1');
    const second = holdEnv(a, 'c2');
    expect(a.held.get(first.id)).toBeNull();
    expect(a.refused).toEqual([`${first.id}:replaced by a newer check of the same project`]);
    expect(a.held.list().map((r) => r.id)).toEqual([second.id]);
  });

  it('check + test internet + matching DevOps run form one group, published as ONE item; a deploy stays apart', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const s = holdShift(a);
    const d = holdDeploy(a);
    expect(e.group?.id).toMatch(GROUP_ID);
    expect(t.group?.id).toBe(e.group?.id);
    expect(s.group?.id).toBe(e.group?.id);
    expect(d.group).toBeUndefined();
    const items = a.sent.at(-1)?.items ?? [];
    expect(items).toHaveLength(2);
    const g = items.find((i) => i.kind === 'group');
    expect(g?.id).toBe(e.group?.id);
    expect(g?.command).toBe(`guildwise-runner approve ${e.group?.id}`);
    expect(g?.summary).toMatch(
      /^Set up App: install Node\.js 22\.23\.5, install dependencies \(1 repository\)/,
    );
    expect(g?.summary).toMatch(/runs without your yes: 1 step$/);
    expect(g?.group?.members.map((m) => m.id).sort()).toEqual([e.id, t.id, s.id].sort());
    expect(g?.group?.actions).toEqual([
      'install Node.js 22.23.5 (checksum-verified download)',
      'install dependencies of App (pnpm install --frozen-lockfile)',
      'internet for the test services of APP',
      'DevOps task for Dev: Clone the repos',
    ]);
    expect(g?.group?.shiftIds).toEqual(['0190a000-0000-7000-8000-0000000000cc']);
    expect(g?.commandHash).toBe(groupHash(PAIRING, e.group?.id ?? '', a.held.group(e.group?.id ?? '')));
    expect(items.find((i) => i.kind === 'deploy.exec')?.id).toBe(d.id);
  });

  it('a grouped member that holds a server command names that command, so the server can link the group to it', () => {
    const a = env();
    const e = holdEnv(a, '0190a000-0000-7000-8000-0000000000dd');
    const t = holdRecipe(a);
    const g = (a.sent.at(-1)?.items ?? []).find((i) => i.kind === 'group');
    expect(g?.commandId).toBeUndefined();
    expect(g?.group?.members.find((m) => m.id === e.id)?.commandId).toBe(
      '0190a000-0000-7000-8000-0000000000dd',
    );
    expect(g?.group?.members.find((m) => m.id === t.id)?.commandId).toBeUndefined();
    // the server schema keeps the member's command id
    expect(HeldItemSchema.parse(g).group?.members.find((m) => m.id === e.id)?.commandId).toBe(
      '0190a000-0000-7000-8000-0000000000dd',
    );
  });

  it('a grouped DevOps run names its request on its member; cancelling it shrinks the group or leaves a single item', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const s = holdShift(a);
    const g = (a.sent.at(-1)?.items ?? []).find((i) => i.kind === 'group');
    expect(g?.requestId).toBeUndefined();
    expect(g?.group?.members.find((m) => m.id === s.id)?.requestId).toBe(REQUEST);
    expect(g?.group?.members.filter((m) => m.id !== s.id).map((m) => m.requestId)).toEqual([
      undefined,
      undefined,
    ]);
    // the server schema keeps the member's request id
    expect(HeldItemSchema.parse(g).group?.members.find((m) => m.id === s.id)?.requestId).toBe(REQUEST);

    expect(a.approvals.withdrawRequest(REQUEST, 'cancelled by Pieter')).toBe(1);
    expect(a.held.get(s.id)).toBeNull();
    const shrunk = (a.sent.at(-1)?.items ?? []).find((i) => i.kind === 'group');
    expect(shrunk?.id).toBe(g?.id);
    expect(shrunk?.group?.members.map((m) => m.id).sort()).toEqual([e.id, t.id].sort());
    expect(shrunk?.group?.members.some((m) => m.requestId)).toBe(false);

    const b = env();
    const e2 = holdEnv(b, 'c1');
    holdShift(b);
    expect((b.sent.at(-1)?.items ?? []).map((i) => i.kind)).toEqual(['group']);
    expect(b.approvals.withdrawRequest(REQUEST, 'cancelled by Pieter')).toBe(1);
    const left = b.sent.at(-1)?.items ?? [];
    expect(left.map((i) => [i.id, i.kind])).toEqual([[e2.id, 'env.ensure']]);
    expect(left[0]?.group).toBeUndefined();
    expect(left[0]?.requestId).toBeUndefined();
  });

  it('a single item is published as before (no group field), with its request hash', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const items = a.sent.at(-1)?.items ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      id: e.id,
      kind: 'env.ensure',
      commandId: 'c1',
      command: `guildwise-runner approve ${e.id}`,
      summary: 'prepare the environment',
      commandHash: H('c1'),
      requestHash: e.version ?? heldVersion(e),
      createdAt: e.createdAt,
      expiresAt: e.expiresAt,
    });
  });
});

describe('heldVersion and groupHash', () => {
  const base: Pick<HeldRecord, 'kind' | 'summary' | 'detail' | 'replay'> = {
    kind: 'recipe.write',
    summary: 's',
    detail: 'd',
    replay: { type: 'command', body: { command: 'recipe.write', payload: { a: 1 } } },
  };

  it('a record without actions keeps exactly its old version', async () => {
    const { canonicalJson } = await import('../src/policy/deploy-pin.ts');
    expect(heldVersion(base)).toBe(sha256Hex(canonicalJson(base)));
    expect(heldVersion({ ...base, actions: [] })).toBe(heldVersion(base));
  });

  it('with actions, the version changes when one action changes', () => {
    const v1 = heldVersion({ ...base, actions: [toolAction('22.23.5')] });
    expect(v1).not.toBe(heldVersion(base));
    expect(heldVersion({ ...base, actions: [toolAction('22.23.6')] })).not.toBe(v1);
  });

  it('is stable under member order and changes with a changed, added or removed member', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const gid = e.group?.id ?? '';
    const members = a.held.group(gid);
    const h = groupHash(PAIRING, gid, members);
    expect(groupHash(PAIRING, gid, [...members].reverse())).toBe(h);
    expect(groupHash(PAIRING, gid, members.slice(1))).not.toBe(h);
    a.approvals.annotate(e.id, 'more text');
    expect(groupHash(PAIRING, gid, a.held.group(gid))).not.toBe(h);
    const after = groupHash(PAIRING, gid, a.held.group(gid));
    holdShift(a);
    expect(groupHash(PAIRING, gid, a.held.group(gid))).not.toBe(after);
    expect(groupHash('/other', gid, members)).not.toBe(h);
  });
});

describe('decideGroup', () => {
  it('approve with the shown hash approves every member with the group hash; tick runs each once, in order', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const gid = e.group?.id ?? '';
    const shown = shownOf(a, gid);
    const out = a.held.decideGroup(gid, 'approved', 'local', shown);
    expect(out.map((r) => r.state)).toEqual(['approved', 'approved']);
    expect(out.every((r) => r.groupHash === shown.hash)).toBe(true);
    await a.approvals.tick();
    expect(a.executed).toEqual([e.id, t.id]);
    await a.approvals.tick();
    expect(a.executed).toEqual([e.id, t.id]);
  });

  it('a wrong hash, a stale version, a member gone or moved: nothing is written', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const gid = e.group?.id ?? '';
    const shown = shownOf(a, gid);
    expect(() => a.held.decideGroup(gid, 'approved', 'local', { ...shown, hash: H('x') })).toThrow(
      HeldVersionMismatch,
    );
    a.approvals.annotate(t.id, 'changed');
    expect(() => a.held.decideGroup(gid, 'approved', 'local', shown)).toThrow(HeldVersionMismatch);
    expect(a.held.group(gid).map((r) => r.state)).toEqual(['held', 'held']);
    const fresh = shownOf(a, gid);
    a.held.remove(t.id);
    expect(() => a.held.decideGroup(gid, 'approved', 'local', fresh)).toThrow(HeldVersionMismatch);
    expect(a.held.get(e.id)?.state).toBe('held');
  });

  it('a member added after display is not covered: it stays held in a new group', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const gid = e.group?.id ?? '';
    const shown = shownOf(a, gid);
    const late = holdShift(a);
    expect(late.group?.id).toBe(gid);
    a.held.decideGroup(gid, 'approved', 'local', shown);
    const now = a.held.get(late.id);
    expect(now?.state).toBe('held');
    expect(now?.group?.id).toMatch(GROUP_ID);
    expect(now?.group?.id).not.toBe(gid);
  });

  it('deny refuses every shown member (none runs); the unseen one moves to a new group', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const gid = e.group?.id ?? '';
    const members = [{ id: e.id }, { id: t.id }];
    const late = holdShift(a);
    a.held.decideGroup(gid, 'denied', 'local', { members });
    expect(a.held.get(late.id)?.group?.id).not.toBe(gid);
    await a.approvals.tick();
    expect(a.executed).toEqual([]);
    expect(a.refused.sort()).toEqual(
      [`${e.id}:denied on the computer`, `${t.id}:denied on the computer`].sort(),
    );
  });

  it('Approvals.decideGroup refuses an approval before setup and writes one audit line per member', () => {
    const pending = env({ setupDone: false });
    const pe = holdEnv(pending, 'c1');
    holdRecipe(pending);
    expect(() =>
      pending.approvals.decideGroup(
        pe.group?.id ?? '',
        'approved',
        'local',
        shownOf(pending, pe.group?.id ?? ''),
      ),
    ).toThrow(/setup/i);

    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const gid = e.group?.id ?? '';
    const shown = shownOf(a, gid);
    const lines: Array<{ action: string; target: string; after?: unknown }> = [];
    a.approvals.decideGroup(gid, 'approved', 'local', shown, (l) => lines.push(l));
    expect(lines.map((l) => [l.action, l.target])).toEqual([
      ['group.approve', gid],
      ['held.approve', `env.ensure ${e.id}`],
      ['held.approve', `test.recipe_egress ${t.id}`],
    ]);
    expect(lines[1]?.after).toEqual({
      group: gid,
      groupHash: shown.hash,
      actions: e.actions?.map((x) => ({ hash: x.hash, label: x.label })),
    });
  });

  it('a passkey assertion for a group without a published challenge is refused and the group stays held', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const r = await a.approvals.onPasskeyAssertion({ itemId: e.group?.id ?? '' } as never);
    expect(r.ok).toBe(false);
    expect(a.executed).toEqual([]);
    expect(a.held.list().every((x) => x.state === 'held')).toBe(true);
  });

  it('a refusal from the web refuses the whole group', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    expect(await a.approvals.onRemoteDeny(e.group?.id ?? '')).toEqual({ ok: true });
    expect(a.executed).toEqual([]);
    expect(a.held.list()).toEqual([]);
    expect(a.refused).toHaveLength(2);
  });
});

describe('text', () => {
  it('the detail lists every action with its fields and the group hash', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const g = groupsOf(a.held.list(), PAIRING).groups[0];
    if (!g) throw new Error('no group');
    const text = groupDetail(g);
    expect(text).toContain('1. install Node.js 22.23.5 (checksum-verified download)');
    expect(text).toContain('https://nodejs.org/dist/v22.23.5/node.tar.xz');
    expect(text).toContain('Runs without your yes:\n  - App cloned at ~/code/app');
    expect(text).toContain(`group ${e.group?.id}   hash ${g.hash}`);
  });

  it('the summary names write folders and DevOps runs in plain words', () => {
    const r = {
      kind: 'env.ensure',
      replay: envEnsure('c1'),
      actions: [heldAction('path.write', 'write to /opt/x', { path: '/opt/x' })],
    } as unknown as HeldRecord;
    const s = { kind: 'devops.task', replay: { type: 'shift.start', body: {} }, summary: 'x' } as HeldRecord;
    expect(groupSummary([r, s])).toBe('Set up App: write to 1 folder, run DevOps outside the box');
  });
});

describe('approvals page and CLI', () => {
  const ctxOf = (a: Env) =>
    ({
      deps: {
        policy: a.store,
        held: a.held,
        decide: (id: string, s: 'approved' | 'denied', x: object, v?: string) =>
          a.held.decide(id, s, 'local', x, v),
        log: quiet,
        status: () => ({ connected: {}, shifts: [], runnerUser: 'u' }),
        offers: () => ({ orgs: [], repos: [] }),
        serverOrigins: [],
        passkeys: new PasskeyStore(a.dir),
      },
      dir: a.dir,
      cli: 'guildwise-runner',
      port: 1,
      instanceName: 'prod',
      now: Date.now,
    }) as unknown as WindowContext;

  it('the page shows a group as one entry and approves it with the rendered hash; a stale one is 409', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const d = holdDeploy(a);
    const ctx = ctxOf(a);
    const waiting = buildState(ctx).waiting as Array<{
      id: string;
      what: string;
      group?: { hash: string; members: Array<{ id: string; version: string }> };
    }>;
    expect(waiting.map((w) => w.id)).toEqual([e.group?.id, d.id]);
    const g = waiting[0];
    if (!g?.group) throw new Error('no group');
    expect(g.what).toBe('Set up a project (several steps)');
    const members = g.group.members.map((m) => ({ id: m.id, version: m.version }));
    const stale = await applyChange(ctx, 'dev', {
      action: 'held.approveGroup',
      id: g.id,
      hash: H('nope'),
      members,
    });
    expect(stale.status).toBe(409);
    expect(
      (
        await applyChange(ctx, 'dev', {
          action: 'held.approveGroup',
          id: g.id,
          hash: g.group.hash,
          members,
          x: 1,
        })
      ).status,
    ).toBe(403);
    const ok = await applyChange(ctx, 'dev', {
      action: 'held.approveGroup',
      id: g.id,
      hash: g.group.hash,
      members,
    });
    expect(ok.status).toBe(200);
    expect(a.held.get(e.id)?.state).toBe('approved');
    expect(a.held.get(t.id)?.state).toBe('approved');
    expect(a.held.get(d.id)?.state).toBe('held');
    const lines = readAudit(a.dir).filter((l) => l.action !== 'refused');
    expect(lines.map((l) => l.action)).toEqual(['group.approve', 'held.approve', 'held.approve']);
    expect(lines[1]?.after).toMatchObject({ group: g.id, groupHash: g.group.hash });
  });

  it('the page shows the same request code as the Desk: the group hash for a group, the version for a single item', () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const d = holdDeploy(a);
    const waiting = buildState(ctxOf(a)).waiting as Array<{
      id: string;
      version?: string;
      requestCode?: string;
      group?: { hash: string };
    }>;
    const g = waiting.find((w) => w.id === e.group?.id);
    const single = waiting.find((w) => w.id === d.id);
    expect(g?.requestCode).toBe(g?.group?.hash.slice(0, 12));
    expect(g?.requestCode).toMatch(/^[0-9a-f]{12}$/);
    expect(single?.requestCode).toBe(single?.version?.slice(0, 12));
    // the request hash the Desk is sent is exactly what the code is cut from
    const rec = a.held.get(d.id);
    if (!rec) throw new Error('no record');
    expect(single?.requestCode).toBe(approvalRequestCode(requestHashOf(rec)));
  });

  it('the page refuses a whole group with held.denyGroup', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    const ctx = ctxOf(a);
    const res = await applyChange(ctx, 'dev', {
      action: 'held.denyGroup',
      id: e.group?.id,
      members: [{ id: e.id }, { id: t.id }],
    });
    expect(res.status).toBe(200);
    expect(a.held.get(e.id)?.state).toBe('denied');
    expect(readAudit(a.dir).map((l) => l.action)).toEqual(['group.deny', 'held.deny', 'held.deny']);
  });

  it('CLI: pending lists a group as one line; approve <gid> prints every action, asks once and audits', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const gid = e.group?.id ?? '';
    pendingList(a.cli);
    expect(a.out.filter((l) => l.startsWith(gid))).toHaveLength(1);
    expect(a.out).toHaveLength(1);
    a.out.length = 0;
    await approve(a.cli, gid);
    expect(a.out.join('\n')).toContain('1. install Node.js 22.23.5');
    expect(a.out.join('\n')).toContain('group hash:');
    expect(a.held.list().every((r) => r.state === 'approved')).toBe(true);
    expect(a.auditLines.map((l) => l.action)).toEqual(['group.approve', 'held.approve', 'held.approve']);
  });

  it('CLI: --pin on a group is refused; deny <gid> refuses all', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    holdRecipe(a);
    const gid = e.group?.id ?? '';
    await expect(approve(a.cli, gid, { pin: true })).rejects.toThrow(/approve the step itself/);
    deny(a.cli, gid);
    expect(a.held.list().every((r) => r.state === 'denied')).toBe(true);
    expect(a.auditLines.map((l) => l.action)).toEqual(['group.deny', 'held.deny', 'held.deny']);
  });

  it('CLI: a group that changed after it was printed is not approved', async () => {
    const a = env();
    const e = holdEnv(a, 'c1');
    const t = holdRecipe(a);
    a.cli.ask = async () => {
      a.approvals.annotate(t.id, 'changed while asking');
      return 'yes';
    };
    await expect(approve(a.cli, e.group?.id ?? '')).rejects.toThrow(/changed after it was printed/);
    expect(a.held.list().every((r) => r.state === 'held')).toBe(true);
  });
});
