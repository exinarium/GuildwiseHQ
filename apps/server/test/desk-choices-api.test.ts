import { randomUUID } from 'node:crypto';
import { DESK_CHOICE_SUBKINDS, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deskDecisionOf } from '../src/desk/choices.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

// Every Desk item that asks the owner something carries complete choices and one recommended choice with a one-line
// reason in the Desk API, also after Ada adds a note, and also for items that waited before the choices existed.
let w: World;
let orgId: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]!.org_id;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q('TRUNCATE desk_items CASCADE');
  await q('DELETE FROM desk_snoozes');
});

const scope = () => ({ orgId, projectId: w.projectId, audience: 'project' as const });
const system = { kind: 'system', id: null } as const;

type Kind = 'approval' | 'escalation' | 'alert' | 'tool';
const KIND_OF: Record<string, Kind> = {
  phase_results: 'alert',
  workstation_local_step: 'alert',
  budget_paused: 'alert',
  repo_create_failed: 'alert',
  release_failed: 'alert',
  vault_conflict: 'escalation',
  loop_parked: 'escalation',
  repeat_question: 'escalation',
  repeat_loop: 'escalation',
  conflict_unresolved: 'escalation',
  stop_loss: 'escalation',
  tester_loop: 'escalation',
  needs_split: 'escalation',
  needs_split_question: 'escalation',
  backlog_triage: 'escalation',
  environment_problem: 'escalation',
  working_branch: 'escalation',
  unmapped_ticket: 'escalation',
  batch_question: 'escalation',
  journey_wait_escalated: 'escalation',
  journey_wait_link: 'escalation',
};

async function created(
  kind: Kind,
  subkind: string | undefined,
  opts: { options?: Array<{ id: string; label: string }>; recommendation?: string; reason?: string } = {},
): Promise<string> {
  const deskItemId = randomUUID();
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind,
          ...(subkind ? { subkind } : {}),
          title: `Choices ${kind}/${subkind ?? '-'}`,
          body: '',
          options: opts.options ?? [],
          ...(opts.recommendation ? { recommendation: opts.recommendation } : {}),
          ...(opts.reason ? { recommendationReason: opts.reason } : {}),
          blocking: true,
          pinned: false,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          projectId: w.projectId,
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  return deskItemId;
}

async function adaNote(deskItemId: string, recommendation?: { text: string; reason: string }): Promise<void> {
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemAnnotated',
        payload: {
          deskItemId,
          note: 'Ada: seen this; context added.',
          by: { kind: 'system' },
          relatedDeskItemIds: [],
        },
      },
      actor: system,
      scope: scope(),
    },
  ]);
  if (recommendation) {
    const actionId = randomUUID();
    await q(`UPDATE desk_items SET ceo_recommendation=$2 WHERE id=$1`, [
      deskItemId,
      { actionId, option: null, text: recommendation.text, reason: recommendation.reason, confidence: 0.8 },
    ]);
  }
}

const find = async (id: string) =>
  (await ok<any>(w.t.req('GET', '/api/desk?status=all', { cookie: w.owner.cookie }))).items.find(
    (i: any) => i.id === id,
  );

function expectComplete(decision: any) {
  expect(decision).toBeTruthy();
  expect(decision.choices.length).toBeGreaterThanOrEqual(1);
  const ids = decision.choices.map((c: any) => c.id);
  expect(ids).toContain(decision.recommended.choiceId);
  expect(decision.recommended.reason.length).toBeGreaterThan(0);
  expect(decision.recommended.reason.length).toBeLessThanOrEqual(200);
  expect(decision.recommended.reason).not.toContain('\n');
  for (const c of decision.choices) expect(['optional', 'none']).toContain(c.note);
}

describe('Desk API: choices and a recommendation on every item that asks the owner', () => {
  const cases: Array<[Kind, string | undefined]> = [
    // a workstation hold is listed only with its live hold (desk-attention tests); its row is checked below
    ...DESK_CHOICE_SUBKINDS.filter((s) => s !== 'workstation_hold').map((s): [Kind, string] => [
      KIND_OF[s] ?? 'approval',
      s,
    ]),
    ['approval', undefined],
    ['escalation', undefined],
    ['tool', undefined],
    ['alert', 'some_blocking_notice'],
  ];

  it.each(cases)('%s/%s: complete choices, kept after an Ada note', async (kind, subkind) => {
    const opts =
      // these creators always store their options (the guard refuses them without)
      subkind &&
      [
        'unmapped_ticket',
        'playbook_workstation',
        'tester_loop',
        'needs_split',
        'needs_split_question',
        'backlog_triage',
        'environment_problem',
        'working_branch',
      ].includes(subkind)
        ? {
            options: [
              { id: randomUUID(), label: 'First' },
              { id: randomUUID(), label: 'Second' },
            ],
          }
        : {};
    const id = await created(kind, subkind, opts);
    const before = await find(id);
    expect(before.status).toBe('open');
    expectComplete(before.decision);

    await adaNote(id);
    const after = await find(id);
    expect(after.status).toBe('open');
    expect(after.baNote).toContain('Ada');
    expect(after.ceoDecision).toBeUndefined();
    expect(after.decision).toEqual(before.decision);
  });

  it('workstation_hold: the row gives Approve / Deny with the passkey the server requires', () => {
    const row = {
      kind: 'approval',
      subkind: 'workstation_hold',
      status: 'open',
      blocking: true,
      options: [],
      data: {},
    };
    const d = deskDecisionOf(row, { passkey: true });
    expect(d?.choices.map((c) => c.id)).toEqual(['approve', 'deny']);
    expect(d?.choices[0]?.passkey).toBe(true);
    // nobody recommends: "nothing runs until you approve it" is a fact about the step, not advice
    expect(d?.recommended).toBeNull();
  });

  it("workstation_hold: Ada's recommendation is the one recommended choice", () => {
    const row = {
      kind: 'approval',
      subkind: 'workstation_hold',
      status: 'open',
      blocking: true,
      options: [],
      data: {},
      ceo_recommendation: { text: 'Deny', reason: 'The project does not need a browser.' },
    };
    expect(deskDecisionOf(row, { passkey: true })?.recommended).toEqual({
      choiceId: 'deny',
      reason: 'The project does not need a browser.',
      by: 'ada',
    });
  });

  it('a plain FYI notice has no decision', async () => {
    const deskItemId = randomUUID();
    await seed(w, [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: 'platform_bug',
            title: 'FYI',
            body: '',
            options: [],
            blocking: false,
            pinned: false,
            affectedCardIds: [],
            projectId: w.projectId,
          },
        },
        actor: system,
        scope: scope(),
      },
    ]);
    expect((await find(deskItemId)).decision).toBeUndefined();
  });

  it("precedence: Ada's recommendation over the creator's over the rule", async () => {
    const rule = await created('approval', 'requirement_gap');
    expect((await find(rule)).decision.recommended).toMatchObject({ choiceId: 'rejected', by: 'rule' });

    const asker = await created('escalation', 'needs_split', {
      options: [
        { id: 'continue', label: 'Continue' },
        { id: 'ba_again', label: 'BA again' },
        { id: 'cancel', label: 'Cancel' },
      ],
      recommendation: 'continue',
      reason: 'The split is already small enough.',
    });
    expect((await find(asker)).decision.recommended).toEqual({
      choiceId: 'continue',
      reason: 'The split is already small enough.',
      by: 'asker',
    });

    const ada = await created('approval', 'requirement_gap');
    await adaNote(ada, { text: 'Finish anyway', reason: 'Only a doc link is missing.' });
    const item = await find(ada);
    expect(item.decision.recommended).toEqual({
      choiceId: 'approved',
      reason: 'Only a doc link is missing.',
      by: 'ada',
    });
    expect(item.attention).toBe('fyi'); // requirement_gap waits only while its card points at it (no card here)
  });

  it('an item that waited before the choices existed (options []) gets its buttons on read', async () => {
    const parked = await created('escalation', 'loop_parked');
    const d = (await find(parked)).decision;
    expect(d.choices.map((c: any) => c.id)).toEqual(['to_ba', 'retry', 'cancel_card']);
    expect(d.recommended.choiceId).toBe('to_ba');
  });

  it('a closed item has no decision', async () => {
    const id = await created('approval', 'repo_create');
    await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
    expect((await find(id)).decision).toBeUndefined();
  });
});
