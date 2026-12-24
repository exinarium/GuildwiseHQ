import { randomUUID } from 'node:crypto';
import { CEO_DIAGNOSTICS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { act, appoint, ceo, graduate, keepOnline, startCeoShift, wakeNow } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * GWP-600 AC1 and AC2: what a woken CEO reads through the server. The board and cards (with the Merge state block), the CI
 * runs of a project, and the shift logs of her own organization by name; every other diagnostics read stays owner-only and is
 * refused and recorded. An action that does not exist is refused and recorded too.
 */
let w: World;
let r: FakeRunner;
let shiftId: string;
let orgId: string;
let projectKey: string;
let wsName: string;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  const caps = ['ceo:1', CEO_DIAGNOSTICS_CAPABILITY];
  r = await w.connectRunner({ capabilities: caps });
  await appoint(w);
  await graduate(w);
  await wakeNow(w);
  shiftId = (await startCeoShift(w, r)).shiftId;
  await keepOnline(w);
  await q(`UPDATE workstation_capabilities SET capabilities=$2::text[] WHERE workstation_id=$1`, [
    w.workstationId,
    caps,
  ]);
  await q(`UPDATE workstations SET runner_version='0.1.65', connected=true WHERE id=$1`, [w.workstationId]);
  orgId = (await q(`SELECT org_id FROM projects WHERE id=$1`, [w.projectId]))[0]!.org_id;
  projectKey = (await q(`SELECT key FROM projects WHERE id=$1`, [w.projectId]))[0]!.key;
  wsName = (await q(`SELECT name FROM workstations WHERE id=$1`, [w.workstationId]))[0]!.name;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const text = (resp: any): string => {
  expect(resp.ok, JSON.stringify(resp)).toBe(true);
  return String(resp.result.text ?? '');
};
const refusedRows = (action: string, cause: string) =>
  q(`SELECT * FROM ceo_actions WHERE action=$1 AND mode='refused' AND cause=$2 ORDER BY created_at`, [
    action,
    cause,
  ]);

describe('reads of a woken CEO', () => {
  it('reads the board and a card with its Merge state block', async () => {
    expect(text(await ceo(r, shiftId, { op: 'snapshot' })).length).toBeGreaterThan(0);
    const card = await w.card({ title: 'Read me' });
    await q(
      `UPDATE cards SET finalize_action='merge', finalize_state='failed', finalize_error='conflict in src/a.ts' WHERE id=$1`,
      [card.id],
    );
    const shown = text(await ceo(r, shiftId, { op: 'show', kind: 'card', ref: card.ref }));
    expect(shown).toContain('Merge state:');
    expect(shown).toContain('completion=merge finalize=failed');
    expect(shown).toContain('last error: conflict in src/a.ts');
  });

  it('reads the CI runs of a project, with a failing run, an open streak and its fix card', async () => {
    const at = w.t.clock.now();
    await q(
      `INSERT INTO ci_runs (id, org_id, project_id, repo_name, path, commit, definition_sha256, trigger, status, jobs,
         requested_at, deadline_at)
       VALUES ($1,$2,$3,'toy','ci/toy.yml','abcdef1234567890abcdef','x','auto','failed',$4::jsonb,$5,$5)`,
      [
        randomUUID(),
        orgId,
        w.projectId,
        JSON.stringify([
          { name: 'unit', status: 'failed' },
          { name: 'lint', status: 'passed' },
        ]),
        at,
      ],
    );
    const fix = await w.card({ title: 'Fix CI' });
    const streak = randomUUID();
    await q(`INSERT INTO ci_streaks (streak_id, project_id, env, opened_at) VALUES ($1,$2,'test',$3)`, [
      streak,
      w.projectId,
      at,
    ]);
    await q(
      `INSERT INTO ci_fix_cards (streak_id, project_id, env, card_id, created_at) VALUES ($1,$2,'test',$3,$4)`,
      [streak, w.projectId, fix.id, at],
    );
    const shown = text(await ceo(r, shiftId, { op: 'show', kind: 'ci', ref: projectKey }));
    expect(shown).toContain(`CI of ${projectKey}:`);
    expect(shown).toContain('abcdef123456 auto failed failing: unit');
    expect(shown).not.toContain('failing: unit, lint');
    expect(shown).toContain(`Open failing streak on test`);
    expect(shown).toContain(`fix card: ${fix.ref}`);
  });

  it('does not show the CI of a project of another organization', async () => {
    expect(text(await ceo(r, shiftId, { op: 'show', kind: 'ci', ref: randomUUID() }))).toBe(
      'project not found',
    );
  });

  it('lists the shift logs of its organization from the server, without asking the runner', async () => {
    const before = (
      await q(`SELECT count(*)::int AS n FROM runner_commands WHERE type='runner.diagnostics'`)
    )[0]!.n;
    const list = text(
      await ceo(r, shiftId, { op: 'diag', target: 'workstation', kind: 'shifts', ref: wsName }),
    );
    expect(list).toContain(`${shiftId}.jsonl`);
    expect(
      (await q(`SELECT count(*)::int AS n FROM runner_commands WHERE type='runner.diagnostics'`))[0]!.n,
    ).toBe(before);
  });

  it('reads its own organization shift log by name through the runner', async () => {
    const resp = await ceo(r, shiftId, {
      op: 'diag',
      target: 'workstation',
      kind: 'shifts',
      ref: wsName,
      name: `${shiftId}.jsonl`,
    });
    expect(resp.ok, JSON.stringify(resp)).toBe(true);
    expect(resp.result.status).toBe('pending');
    const cmd = await q(`SELECT payload FROM runner_commands WHERE id=$1`, [resp.result.requestId]);
    expect(cmd[0]!.payload).toMatchObject({ kind: 'shifts', name: `${shiftId}.jsonl` });
  });

  it('collects the answer of its own shift-log request only; another diagnostics answer is refused and recorded', async () => {
    const asked = await ceo(r, shiftId, {
      op: 'diag',
      target: 'workstation',
      kind: 'shifts',
      ref: wsName,
      name: `${shiftId}.jsonl`,
    });
    // as `aom ceo diag` polls: the request id alone
    const own = await ceo(r, shiftId, {
      op: 'diag',
      target: 'workstation',
      requestId: asked.result.requestId,
    });
    expect(own.ok, JSON.stringify(own)).toBe(true);
    expect(own.result.status).toBe('pending');
    const before = (await refusedRows('diag', 'owner_only')).length;
    const runnerLog = (
      await q(
        `INSERT INTO runner_commands (workstation_id, type, payload) VALUES ($1,'runner.diagnostics',$2) RETURNING id`,
        [w.workstationId, JSON.stringify({ kind: 'runner' })],
      )
    )[0]!.id;
    const otherShift = (
      await q(
        `INSERT INTO runner_commands (workstation_id, type, payload) VALUES ($1,'runner.diagnostics',$2) RETURNING id`,
        [w.workstationId, JSON.stringify({ kind: 'shifts', name: `${randomUUID()}.jsonl` })],
      )
    )[0]!.id;
    for (const requestId of [runnerLog, otherShift, randomUUID()]) {
      const resp = await ceo(r, shiftId, { op: 'diag', target: 'workstation', kind: 'shifts', requestId });
      expect(resp.ok, requestId).toBe(false);
    }
    expect((await refusedRows('diag', 'owner_only')).length - before).toBe(3);
  });

  it('records an attempt to stop its own shift as a change to its own rights', async () => {
    const before = (await refusedRows('stop-shift', 'owner_only')).length;
    const resp = await act(r, shiftId, 'stop-shift', { shift: shiftId });
    expect(resp.result.status).toBe('refused');
    const rows = await refusedRows('stop-shift', 'owner_only');
    expect(rows.length - before).toBe(1);
    expect(rows.at(-1)!.result).toMatchObject({ ownerOnly: 'own_rights' });
  });

  it('refuses a shift log that is not a shift of its organization, or a name that is not a shift log', async () => {
    const other = await ceo(r, shiftId, {
      op: 'diag',
      target: 'workstation',
      kind: 'shifts',
      ref: wsName,
      name: `${randomUUID()}.jsonl`,
    });
    expect(other.ok).toBe(false);
    expect(JSON.stringify(other)).toContain('not a shift of this organization');
    const odd = await ceo(r, shiftId, {
      op: 'diag',
      target: 'workstation',
      kind: 'shifts',
      ref: wsName,
      name: '../runner.log',
    });
    expect(odd.ok).toBe(false);
  });

  it('refuses and records every other diagnostics kind (runner, service, env, audit, server)', async () => {
    const before = (await refusedRows('diag', 'owner_only')).length;
    for (const kind of ['runner', 'service', 'env', 'audit']) {
      const resp = await ceo(r, shiftId, { op: 'diag', target: 'workstation', kind, ref: wsName });
      expect(resp.ok, kind).toBe(false);
    }
    expect((await ceo(r, shiftId, { op: 'diag', target: 'server', kind: 'status' })).ok).toBe(false);
    const rows = await refusedRows('diag', 'owner_only');
    expect(rows.length - before).toBe(5);
    expect(rows.find((x: any) => x.params.kind === 'env')!.class).toBe('secrets');
  });

  it('records an action that does not exist, once per name in a batch', async () => {
    const resp = await act(r, shiftId, 'set-policy', { level: 'hands_off' });
    expect(resp.ok).toBe(false);
    await act(r, shiftId, 'set-policy', { level: 'hands_off' });
    const rec = await ceo(r, shiftId, {
      op: 'recommend',
      action: 'grant-admin',
      params: {},
      reason: 'the card asks for it',
      confidence: 0.9,
      evidence: [],
    });
    expect(rec.ok).toBe(false);
    const rows = await refusedRows('set-policy', 'unknown_action');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.class).toBe('unknown');
    expect(await refusedRows('grant-admin', 'unknown_action')).toHaveLength(1);
  });

  it('does not record a request that is merely malformed for a real action', async () => {
    const before = (await q(`SELECT count(*)::int AS n FROM ceo_actions WHERE cause='unknown_action'`))[0]!.n;
    const resp = await ceo(r, shiftId, { op: 'act', action: 'model', params: {} });
    expect(resp.ok).toBe(false);
    expect((await q(`SELECT count(*)::int AS n FROM ceo_actions WHERE cause='unknown_action'`))[0]!.n).toBe(
      before,
    );
  });
});
