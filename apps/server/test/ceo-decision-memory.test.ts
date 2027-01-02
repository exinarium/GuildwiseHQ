import {
  type CeoPolicy,
  CI_CHECKS_CAPABILITY,
  CI_RUN_CAPABILITY,
  type CiDefinition,
  type CiInspectResult,
  type CiJobResult,
  ciFileHash,
  ciFilePath,
  involvementPreset,
  serializeCiDefinition,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCeoBrief, buildOwnerContext } from '../src/ceo/brief.ts';
import { recordCorrection } from '../src/ceo/corrections.ts';
import {
  ageDecisionMemories,
  DECISION_ACTIVE_MAX,
  DECISION_BLOCK_MAX_CHARS,
  decisionsBriefSection,
  recordDecisionIn,
  refsOf,
  showDecision,
} from '../src/ceo/decision-memory.ts';
import { makeEnv, ownerPrincipal, runAction } from '../src/ceo/engine.ts';
import { relevantMemories, searchMemories } from '../src/ceo/memory.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { observeCi } from '../src/delivery/ci-checks.ts';
import { applyCiRunResult } from '../src/delivery/ci-runs.ts';
import { requestDeployRun } from '../src/delivery/runs.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { type DeliveryWorld, deliveryWorld, P5_RECIPE_YAML, parseFixture } from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { ok } from './helpers/world.ts';

/**
 * The operator loop (GWP-420) on a failing CI streak: one fix card per streak that names the failing commit, none on a
 * second pass, nothing asked of the owner, and nothing done at Hands-on.
 */
let d: DeliveryWorld;
let r: FakeRunner;
let repoName: string;
const SHA_A = 'a7'.repeat(20);
const SHA_B = 'b8'.repeat(20);

const RECIPE = P5_RECIPE_YAML.replace(
  /releasedBy: auto\n {4}gate: none/,
  'releasedBy: auto\n    gate:\n      requires:\n        - { checksPassed: ci, sameCommit: true }',
).replace('trigger: after_merge', 'trigger: on_request');

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({
    capabilities: ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  });
  await appoint(d.w, 'Ada Prime');
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    d.w.workstationId,
    ['ceo:1', 'delivery:1', CI_CHECKS_CAPABILITY, CI_RUN_CAPABILITY],
  ]);
  const o = await d.observe(parseFixture(RECIPE));
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
  repoName = (await q('SELECT name FROM project_repos WHERE id=$1', [d.w.repoId]))[0]!.name as string;
  const def: CiDefinition = {
    version: 1,
    repo: repoName,
    jobs: [{ name: 'test', services: [], secrets: [], steps: [{ name: 'Unit tests', run: 'pnpm test' }] }],
  };
  const sha256 = ciFileHash(serializeCiDefinition(def));
  const inspected: CiInspectResult = {
    ok: true,
    vaultCommit: null,
    files: [{ path: ciFilePath(repoName), sha256, definition: def, secret: null }],
  };
  await observeCi(ctx(), d.w.projectId, inspected, d.w.workstationId);
  await ok(
    d.w.t.req('POST', `/api/projects/${d.w.projectId}/ci-checks/${d.w.repoId}/approve`, {
      cookie: d.w.owner.cookie,
      body: { sha256 },
    }),
  );
  vi.spyOn(ctx().services.commitProbe, 'probe').mockImplementation(async (_ws, req) => ({
    kind: 'commit',
    sha: req.sha ?? SHA_A,
    shortSha: (req.sha ?? SHA_A).slice(0, 7),
    subject: null,
    author: null,
    committedAt: null,
    ...(req.submodules ? { submodules: [] } : {}),
  }));
});
afterAll(async () => {
  vi.restoreAllMocks();
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const ctx = () => d.w.t.app.ctx;
const deploy = (commit: string) =>
  requestDeployRun(ctx(), {
    projectId: d.w.projectId,
    env: 'local',
    commit,
    trigger: 'request',
    requester: { kind: 'owner', id: d.w.owner.id, name: 'Owner', provenance: 'session' },
  });

const job = (status: 'passed' | 'failed'): CiJobResult => ({
  name: 'test',
  status,
  durationMs: 1500,
  summary: status,
  failingStep: status === 'failed' ? { index: 0, name: 'Unit tests', command: 'pnpm test' } : null,
  steps: [{ name: 'Unit tests', status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1500 }],
  logTail: ['FAIL src/a.test.ts'],
  logPath: '/tmp/x.log',
  services: [],
  secrets: [],
});

async function finishFailed(commit: string) {
  const cmd = (await q(`SELECT id, payload FROM runner_commands WHERE type='ci.run' ORDER BY created_at`))
    .filter((c: any) => c.payload.commit === commit)
    .at(-1) as any;
  expect(cmd).toBeDefined();
  await applyCiRunResult(ctx(), d.w.workstationId, cmd.id, cmd.payload, true, {
    runId: cmd.payload.runId,
    outcome: 'failed',
    error: null,
    commit: cmd.payload.commit,
    sha256: cmd.payload.sha256,
    jobs: [job('failed')],
    durationMs: 2000,
  });
}

const setLevel = async (level: 'hands_on' | 'check_ins' | 'hands_off') => {
  const cur = (await ok<any>(d.w.t.req('GET', '/api/ceo/policy', { cookie: d.w.owner.cookie })))
    .policy as CeoPolicy;
  await ok<any>(
    d.w.t.req('PUT', '/api/ceo/policy', {
      cookie: d.w.owner.cookie,
      body: {
        policy: { ...cur, involvement: involvementPreset(level) },
        confirmDelegation: true,
        confirmInvolvement: true,
      },
    }),
  );
};
const pass = async () => {
  d.w.t.clock.advance(6 * 60_000);
  await ctx().services.signals.run();
};

let orgId = '';
const decisions = () =>
  q(`SELECT * FROM ceo_memories WHERE org_id=$1 AND kind='decision' ORDER BY created_at`, [orgId]) as Promise<
    any[]
  >;
const textOf = async (id: string) =>
  String((await q('SELECT text FROM ceo_memory_text WHERE memory_id=$1', [id]))[0]?.text ?? '');

describe('Ada decision memory (GWP-421)', () => {
  it('an operator action that files a fix card records one decision memory with its reason, subject, refs and level', async () => {
    orgId = (await q(`SELECT id FROM organizations WHERE owner_user_id=$1`, [d.w.owner.id]))[0]!.id as string;
    await setLevel('check_ins');
    await deploy(SHA_A);
    await finishFailed(SHA_A);
    await pass();
    const made = (await q(`SELECT payload FROM events WHERE type='CiFixCardsCreated' AND project_id=$1`, [
      d.w.projectId,
    ])) as any[];
    expect(made).toHaveLength(1);
    const cardId = made[0].payload.cards[0].cardId as string;
    const ref = (await q('SELECT ref FROM cards WHERE id=$1', [cardId]))[0]!.ref as string;
    const list = await decisions();
    expect(list).toHaveLength(1);
    const m = list[0];
    expect(m).toMatchObject({
      source: 'ceo_decision',
      status: 'active',
      class: 'ci.fix_card',
      subject_kind: 'project',
      subject_id: d.w.projectId,
      involvement_level: 'check_ins',
      situation: `ci_red:${d.w.projectId}:local`,
    });
    expect(m.action_id).toBeTruthy();
    expect(m.refs).toEqual(expect.arrayContaining([cardId, ref]));
    const reason = (await q('SELECT reason FROM ceo_actions WHERE id=$1', [m.action_id]))[0]!
      .reason as string;
    expect(await textOf(m.id)).toContain(reason.slice(0, 40));
    // "why did you file <card>?" is answered from the record
    const why = await showDecision(ctx(), orgId, ref);
    expect(why).toContain(reason.slice(0, 40));
    expect(why).toContain('not corrected');
  });

  it('a second pass on the same streak records no second decision', async () => {
    await pass();
    expect(await decisions()).toHaveLength(1);
  });

  it('the shift brief and the first chat turn carry the decision as data, never under the owner rules', async () => {
    const ceo = (await loadCeo(ctx().pool, orgId))!;
    const agent = (await q('SELECT * FROM agents WHERE id=$1', [ceo.agentId]))[0]!;
    const { text } = await buildCeoBrief(ctx(), ceo, agent, [], 'wake');
    const at = text.indexOf('## Your past decisions');
    expect(at).toBeGreaterThan(text.indexOf("## The owner's rules"));
    expect(text.slice(text.indexOf("## The owner's rules"), at)).not.toContain('ci.fix_card');
    expect(text.slice(at)).toContain('[check_ins]');
    expect(text.slice(at)).toContain('File');
    const chat = await buildOwnerContext(ctx(), ceo, {});
    expect(chat).toContain('## Your past decisions');
    // later turns' "new since" list never carries decisions
    const later = await buildOwnerContext(ctx(), ceo, { since: new Date(0) });
    expect(later ?? '').not.toContain('[decision]');
  });

  it('decision memories are not owner rules, search hits or evidence', async () => {
    const [m] = await decisions();
    const text = await textOf(m.id);
    const word = text.split(/\W+/).find((w) => w.length > 5) ?? 'card';
    expect((await relevantMemories(ctx(), orgId, text)).some((x) => x.kind === 'decision')).toBe(false);
    expect((await searchMemories(ctx(), orgId, word)).some((x) => x.kind === 'decision')).toBe(false);
  });

  it('a correction is stored next to the decision, and the same situation is then only recommended', async () => {
    const [m] = await decisions();
    const owner = { id: d.w.owner.id, email: 'o@x.test', displayName: 'Owner' } as any;
    await recordCorrection(ctx(), owner, orgId, {
      actionId: m.action_id,
      text: 'Do not file fix cards for the local environment',
      rule: 'Do not file fix cards for the local environment: I look at those myself',
      remedy: 'none',
      makeRule: true,
    } as any);
    const cors = (await q(`SELECT * FROM ceo_memories WHERE about_memory_id=$1`, [m.id])) as any[];
    expect(cors).toHaveLength(1);
    expect(cors[0]).toMatchObject({ kind: 'correction', status: 'active' });
    const shown = await showDecision(ctx(), orgId, m.action_id);
    expect(shown).toContain('CORRECTED by the owner');
    expect(shown).toContain('I look at those myself');

    const ceo = (await loadCeo(ctx().pool, orgId))!;
    const agent = (await q('SELECT id, name FROM agents WHERE id=$1', [ceo.agentId]))[0]! as any;
    const origin = { kind: 'wake' as const, scopeId: `operator:${orgId}`, untrusted: false };
    const call = (key: string) =>
      runAction(
        makeEnv(ctx(), ceo, agent, d.w.owner as any, origin),
        {
          op: 'act',
          action: 'ci-fix-card',
          params: { project: d.w.projectId, env: 'local' },
          reason: 'CI is red again',
          confidence: 0.9,
          evidence: [],
          key,
          dryRun: false,
        } as any,
        origin,
      );
    void ownerPrincipal;
    const again = await call('again-1');
    expect(again.status).toBe('recommended');
    expect(again.message).toContain('corrected this same decision');
    expect(await decisions()).toHaveLength(1);

    // the brief marks the decision as corrected
    const block = await decisionsBriefSection(ctx(), orgId, { maxLines: 20 });
    expect(block).toContain('CORRECTED');
    // retiring the correction lifts the guard
    await q(`UPDATE ceo_memories SET status='retired' WHERE about_memory_id=$1`, [m.id]);
    const lifted = await call('again-2');
    expect(lifted.status).not.toBe('recommended');
  });

  it('refsOf reads ids and card refs from a result, at most 20', () => {
    expect(refsOf({ cardId: 'c1', cards: [{ id: 'c2', ref: 'GWP-1' }], cardIds: ['c3'] })).toEqual([
      'c1',
      'c3',
      'c2',
      'GWP-1',
    ]);
    expect(refsOf({ cardIds: Array.from({ length: 40 }, (_, i) => `id${i}`) })).toHaveLength(20);
    expect(refsOf(undefined)).toEqual([]);
  });

  it('the start context stays bounded after many decisions, and ageing retires old uncorrected ones only', async () => {
    const ceo = (await loadCeo(ctx().pool, orgId))!;
    const longReason = 'because '.repeat(80);
    for (let i = 0; i < 40; i++) {
      await withAppendTx(ctx().pool, (tx) =>
        recordDecisionIn(ctx(), tx, {
          orgId,
          ceoAgentId: ceo.agentId!,
          cls: i % 2 ? 'card.cancel' : 'ci.fix_card',
          actionId: crypto.randomUUID(),
          what: `Thing ${i}`,
          reason: `${longReason} sk-ant-api03-${'a'.repeat(30)}`,
          subjectKind: 'card',
          subjectId: `card-${i}`,
          subjectLabel: `Card ${i} ${'x'.repeat(200)}`,
          refs: [],
          level: 'hands_off',
        }),
      );
    }
    const block = await decisionsBriefSection(ctx(), orgId, { maxLines: 20 });
    expect(block.length).toBeLessThanOrEqual(DECISION_BLOCK_MAX_CHARS);
    const lines = block.split('\n').filter((l) => /^\d{4}-\d\d-\d\d /.test(l));
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(block).toContain('Older or not shown');
    expect(block).not.toContain('sk-ant-api03-aaaa');
    const chat = await decisionsBriefSection(ctx(), orgId, { maxLines: 10 });
    expect(chat.split('\n').filter((l) => /^\d{4}-\d\d-\d\d /.test(l)).length).toBeLessThanOrEqual(10);

    // ageing: nothing is old yet; 31 days later everything uncorrected goes, the corrected one stays
    expect(await ageDecisionMemories(ctx(), orgId, d.w.t.clock.now())).toBe(0);
    const later = new Date(d.w.t.clock.now().getTime() + 31 * 86_400_000);
    const n = await ageDecisionMemories(ctx(), orgId, later);
    expect(n).toBeGreaterThanOrEqual(40);
    const active = await q(
      `SELECT id FROM ceo_memories WHERE org_id=$1 AND kind='decision' AND status='active'`,
      [orgId],
    );
    expect(active.length).toBeLessThanOrEqual(DECISION_ACTIVE_MAX);
    // a retired decision still answers "why"
    const retiredOne = (
      await q(
        `SELECT subject_id FROM ceo_memories WHERE kind='decision' AND status='retired' AND subject_id LIKE 'card-%' LIMIT 1`,
      )
    )[0]!;
    expect(await showDecision(ctx(), orgId, retiredOne.subject_id)).toContain('aged out');
    expect(await ageDecisionMemories(ctx(), orgId, later)).toBe(0);
  });

  it('an unknown reference says nothing is recorded', async () => {
    expect(await showDecision(ctx(), orgId, 'GWP-99999')).toContain('no recorded decision');
  });
});
