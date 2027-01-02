import { randomUUID } from 'node:crypto';
import { DESK_CHOICE_SUBKINDS, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import { seed } from './helpers/seed.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

// AC "after Ada adds a note to a waiting item, the item is still on the owner's Desk with all its buttons, and a button
// press still resolves it" and AC "no item kind needs the console": every kind is decided through POST /api/desk/:id/decide,
// which calls the same command as the Desk button.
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
const ALERTS = [
  'phase_results',
  'workstation_local_step',
  'budget_paused',
  'repo_create_failed',
  'release_failed',
];
const ESCALATIONS = [
  'vault_conflict',
  'loop_parked',
  'repeat_question',
  'repeat_loop',
  'conflict_unresolved',
  'stop_loss',
  'tester_loop',
  'needs_split',
  'needs_split_question',
  'backlog_triage',
  'environment_problem',
  'working_branch',
  'unmapped_ticket',
  'batch_question',
  'journey_wait_escalated',
  'journey_wait_link',
];
const kindOf = (s: string): Kind =>
  ALERTS.includes(s) ? 'alert' : ESCALATIONS.includes(s) ? 'escalation' : 'approval';
// creators that always store their own options (the guard refuses them without)
const WITH_OPTIONS = [
  'unmapped_ticket',
  'playbook_workstation',
  'tester_loop',
  'needs_split',
  'needs_split_question',
  'backlog_triage',
  'environment_problem',
  'working_branch',
];

const FIRST = randomUUID();
const SECOND = randomUUID();

async function waitingWithAdaNote(kind: Kind, subkind: string | undefined): Promise<string> {
  const deskItemId = randomUUID();
  const options =
    subkind && WITH_OPTIONS.includes(subkind)
      ? [
          { id: FIRST, label: 'First' },
          { id: SECOND, label: 'Second' },
        ]
      : [];
  await seed(w, [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind,
          ...(subkind ? { subkind } : {}),
          title: `Decide ${kind}/${subkind ?? '-'}`,
          body: 'What the owner needs to know.',
          options,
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
  return deskItemId;
}

const find = async (id: string) =>
  (await ok<any>(w.t.req('GET', '/api/desk?status=all', { cookie: w.owner.cookie }))).items.find(
    (i: any) => i.id === id,
  );
const decide = (id: string, choiceId: string, note?: string) =>
  w.t.req('POST', `/api/desk/${id}/decide`, {
    cookie: w.owner.cookie,
    body: { choiceId, ...(note ? { note } : {}) },
  });

// Items whose resolve acts on a record of their own (a repository request, a release, a DevOps request, ...): with no
// such record here the existing command refuses the press; their buttons are tested with the record in their own suites.
const LINKED = [
  'large_merge',
  'standing_order',
  'repo_create',
  'playbook_workstation',
  'devops',
  'size_exception',
  'outbound',
  'ship_release',
  'definition',
  'working_branch',
  'unmapped_ticket',
  'vault_conflict',
  'repo_create_failed',
  'release_failed',
];
const NOT_A_CHOICE = /is not one of this item's choices/;

// Effects the Desk carries out on the item itself; the others call a card, journey, phase, CI or budget command whose
// own state these items do not have here (their buttons are tested with that state in their own suites).
const ON_THE_ITEM = ['answer', 'resolve', 'dismiss'];

const cases: Array<[Kind, string | undefined]> = [
  ...DESK_CHOICE_SUBKINDS.filter((s) => s !== 'workstation_hold').map((s): [Kind, string] => [kindOf(s), s]),
  ['approval', undefined],
  ['escalation', undefined],
  ['tool', undefined],
  ['alert', 'some_blocking_notice'],
];

describe('POST /api/desk/:id/decide after an Ada note', () => {
  it.each(cases)('%s/%s: every button is still there and a press decides the item', async (kind, subkind) => {
    const probe = await waitingWithAdaNote(kind, subkind);
    const shown = await find(probe);
    expect(shown.status).toBe('open');
    expect(shown.baNote).toContain('Ada');
    const choices = shown.decision.choices as Array<{ id: string; effect: { via: string } }>;
    expect(choices.length).toBeGreaterThanOrEqual(1);

    for (const choice of choices) {
      const id = await waitingWithAdaNote(kind, subkind);
      const res = await decide(id, choice.id);
      if (choice.effect.via === 'elsewhere' || choice.effect.via === 'workstation_hold') {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('decide_elsewhere');
      } else if (ON_THE_ITEM.includes(choice.effect.via) && !(subkind && LINKED.includes(subkind))) {
        expect(res.status, `${subkind}/${choice.id}: ${JSON.stringify(res.body)}`).toBe(200);
        expect((await find(id)).status).not.toBe('open');
      } else if (res.status === 200) {
        // a choice that needs no record of its own (reject, dismiss, acknowledge) decides the item
        expect((await find(id)).status).not.toBe('open');
      } else {
        // reached its own command (refused there for the missing record, card, journey, phase or environment), never
        // "not one of this item's choices" and never resolved silently
        expect(res.status, `${subkind}/${choice.id}`).toBeLessThan(500);
        expect(JSON.stringify(res.body)).not.toMatch(NOT_A_CHOICE);
        expect((await find(id)).status).toBe('open');
      }
    }
  });

  it('refuses a choice the item does not offer and a second decision', async () => {
    const id = await waitingWithAdaNote('escalation', 'loop_parked');
    expect((await decide(id, 'no_such_choice')).status).toBe(404);
    expect((await decide(id, 'to_ba')).status).toBe(200);
    expect((await decide(id, 'retry')).status).toBe(409);
  });

  it('an optional note is recorded with the press, and the press works without one', async () => {
    const withNote = await waitingWithAdaNote('approval', 'requirement_gap');
    expect((await decide(withNote, 'rejected', 'Add the doc link first.')).status).toBe(200);
    const without = await waitingWithAdaNote('approval', 'requirement_gap');
    expect((await decide(without, 'rejected')).status).toBe(200);
    expect((await find(withNote)).status).not.toBe('open');
    expect((await find(without)).status).not.toBe('open');
  });
});
