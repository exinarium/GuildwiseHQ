import { describe, expect, it } from 'vitest';
import {
  ApprovalSendBackRequestSchema,
  BatchAskDataSchema,
  DESK_CHOICE_SPECS,
  DESK_CHOICE_SUBKINDS,
  DESK_DEFAULT_NOTE,
  type DeskDecisionInput,
  DeskItemDecisionSchema,
  DeskItemKind,
  deskChoiceMin,
  deskChoiceSpecOf,
  deskDecisionFor,
  deskStoredChoices,
  PHASE_DESK_SUBKIND,
  PLATFORM_DESK_SUBKIND,
  QaSendBackRequestSchema,
  RELEASE_SIGNATURE_SUBKIND,
  ReopenPhaseRequestSchema,
  SIZE_EXCEPTION_SUBKIND,
  WORKING_BRANCH_SUBKIND,
} from '../src/index.ts';

/** The decision subkinds the server classifies as "Waiting on you" (apps/server queries/desk-attention.ts). */
const SERVER_DECISION_SUBKINDS = [
  'approval_step',
  'large_merge',
  'requirement_gap',
  'manual_qa',
  'journey_gate',
  'workstation_hold',
  'workstation_local_step',
  'devops',
  RELEASE_SIGNATURE_SUBKIND,
  'ship_release',
  PLATFORM_DESK_SUBKIND.deployApproval,
  PLATFORM_DESK_SUBKIND.downtimeApproval,
  'ceo_permission',
  'ci_blocked',
];

/** The approval subkinds the Desk draws its own buttons for. */
const RENDERED_SUBKINDS = [
  'ceo_recommendation',
  'taste_rule',
  'standing_order',
  'repo_create',
  'pack_assignment',
  'playbook_workstation',
  SIZE_EXCEPTION_SUBKIND,
  'outbound',
  PHASE_DESK_SUBKIND.proposal,
  PHASE_DESK_SUBKIND.done,
  PHASE_DESK_SUBKIND.results,
  'journey_wait_escalated',
  'journey_wait_link',
  WORKING_BRANCH_SUBKIND,
  'unmapped_ticket',
  'loop_parked',
  'repeat_question',
  'repeat_loop',
  'conflict_unresolved',
  'stop_loss',
  'tester_loop',
  'needs_split',
  'needs_split_question',
  'batch_question',
];

const KIND_OF: Record<string, DeskItemKind> = {
  manual_qa: 'approval',
  phase_results: 'alert',
  workstation_local_step: 'alert',
  vault_conflict: 'escalation',
  budget_paused: 'alert',
  repo_create_failed: 'alert',
  release_failed: 'alert',
};

function input(
  kind: DeskItemKind,
  subkind: string | null,
  over: Partial<DeskDecisionInput> = {},
): DeskDecisionInput {
  return {
    kind,
    subkind,
    status: 'open',
    blocking: true,
    isDecision: kind === 'approval',
    options: [
      { id: 'o1', label: 'First' },
      { id: 'o2', label: 'Second' },
    ],
    recommendation: null,
    ...over,
  };
}

/** Kinds whose registry entry has no standing recommendation: only Ada or the asker recommends. */
const NO_STANDING_RECOMMENDATION = ['workstation_hold'];

function check(kind: DeskItemKind, subkind: string | null) {
  const spec = deskChoiceSpecOf(kind, subkind);
  expect(spec, `${kind}/${subkind} has a registry entry`).not.toBeNull();
  const d = deskDecisionFor(input(kind, subkind));
  expect(d, `${kind}/${subkind} has a decision`).not.toBeNull();
  const decision = DeskItemDecisionSchema.parse(d);
  expect(decision.choices.length, `${kind}/${subkind} choices`).toBeGreaterThanOrEqual(spec?.min ?? 2);
  const ids = decision.choices.map((ch) => ch.id);
  expect(new Set(ids).size, `${kind}/${subkind} unique ids`).toBe(ids.length);
  if (subkind && NO_STANDING_RECOMMENDATION.includes(subkind)) {
    expect(decision.recommended, `${kind}/${subkind} has no standing recommendation`).toBeNull();
  } else {
    const rec = decision.recommended;
    expect(rec, `${kind}/${subkind} has a recommendation`).not.toBeNull();
    expect(ids).toContain(rec?.choiceId);
    expect(rec?.reason.length).toBeGreaterThan(0);
    expect(rec?.reason.length).toBeLessThanOrEqual(200);
    expect(rec?.reason).not.toMatch(/\n/);
  }
  for (const ch of decision.choices) expect(['optional', 'none']).toContain(ch.note);
}

describe('desk choice registry', () => {
  it.each(DESK_CHOICE_SUBKINDS.map((s) => [s]))('%s has complete choices and a recommendation', (subkind) => {
    check(KIND_OF[subkind] ?? 'approval', subkind);
  });

  it.each(DeskItemKind.options.filter((k) => k !== 'rating').map((k) => [k]))(
    'kind %s (no subkind) falls back to complete choices',
    (kind) => check(kind, null),
  );

  it('covers every decision subkind the server waits on and every subkind the Desk draws', () => {
    for (const s of [...SERVER_DECISION_SUBKINDS, ...RENDERED_SUBKINDS]) {
      expect(DESK_CHOICE_SUBKINDS, s).toContain(s);
    }
  });

  it('has one entry per key', () => {
    const keys = DESK_CHOICE_SPECS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('no choice requires a note', () => {
    for (const s of DESK_CHOICE_SUBKINDS) {
      const d = deskDecisionFor(input(KIND_OF[s] ?? 'approval', s));
      for (const ch of d?.choices ?? []) expect(ch.note).not.toBe('required');
    }
  });
});

describe('deskDecisionFor', () => {
  it('is null for closed items, ratings and plain notices', () => {
    expect(deskDecisionFor(input('approval', 'large_merge', { status: 'resolved' }))).toBeNull();
    expect(deskDecisionFor(input('rating', null))).toBeNull();
    expect(deskDecisionFor(input('alert', 'platform_bug', { blocking: false }))).toBeNull();
  });

  it('uses the rule default when nobody recommends', () => {
    const d = deskDecisionFor(input('approval', 'requirement_gap'));
    expect(d?.recommended).toMatchObject({ choiceId: 'rejected', by: 'rule' });
  });

  it('a workstation hold has no recommendation unless Ada gives one', () => {
    const none = deskDecisionFor(input('alert', 'workstation_hold'));
    expect(none?.choices.map((ch) => ch.id)).toEqual(['approve', 'deny']);
    expect(none?.recommended).toBeNull();
    expect(
      deskDecisionFor(input('alert', 'workstation_hold', { ada: { text: 'Deny', reason: 'x' } }))
        ?.recommended,
    ).toEqual({ choiceId: 'deny', by: 'ada', reason: 'x' });
    expect(
      deskDecisionFor(input('alert', 'workstation_hold', { ada: { text: 'Approve' } }))?.recommended,
    ).toMatchObject({ choiceId: 'approve', by: 'ada' });
  });

  it('marks the ceo_permission and general approval defaults as facts, keeping their default choice', () => {
    expect(deskDecisionFor(input('approval', 'ceo_permission'))?.recommended).toEqual({
      choiceId: 'rejected',
      reason: 'Nothing runs until you allow it.',
      by: 'rule',
      fact: true,
    });
    expect(deskDecisionFor(input('approval', 'something_new'))?.recommended).toMatchObject({
      choiceId: 'rejected',
      fact: true,
    });
    expect(deskDecisionFor(input('approval', 'large_merge'))?.recommended?.fact).toBeUndefined();
    // Ada's own recommendation is advice, never a fact
    expect(
      deskDecisionFor(input('approval', 'ceo_permission', { ada: { text: 'Allow', reason: 'Safe.' } }))
        ?.recommended,
    ).toEqual({ choiceId: 'approved', reason: 'Safe.', by: 'ada' });
  });

  it("prefers Ada's recommendation over the asker's and the rule", () => {
    const d = deskDecisionFor(
      input('approval', 'requirement_gap', {
        recommendation: 'rejected',
        ada: { option: null, text: 'Finish anyway', reason: 'Only a doc link is missing.\nMore text.' },
      }),
    );
    expect(d?.recommended).toEqual({
      choiceId: 'approved',
      reason: 'Only a doc link is missing.',
      by: 'ada',
    });
  });

  it("names the CEO by the configured name when Ada's recommendation has no reason, Ada by default", () => {
    const named = deskDecisionFor(
      input('approval', 'requirement_gap', { ada: { text: 'Finish anyway' }, ceoName: 'Cora' }),
    );
    expect(named?.recommended).toEqual({ choiceId: 'approved', reason: 'Cora recommends this.', by: 'ada' });
    const plain = deskDecisionFor(input('approval', 'requirement_gap', { ada: { text: 'Finish anyway' } }));
    expect(plain?.recommended?.reason).toBe('Ada recommends this.');
    const proposal = deskDecisionFor(input('approval', 'ceo_recommendation', { ceoName: 'Cora', data: {} }));
    expect(proposal?.recommended?.reason).toBe('Cora proposes this; the reason is above.');
  });

  it("uses the asker's recommendation with its reason", () => {
    const d = deskDecisionFor(
      input('question', null, {
        recommendation: 'o2',
        recommendationReason: 'Cheaper.',
        askerName: 'Barbara',
      }),
    );
    expect(d?.recommended).toEqual({ choiceId: 'o2', reason: 'Cheaper.', by: 'asker' });
    const plain = deskDecisionFor(input('question', null, { recommendation: 'o1', askerName: 'Barbara' }));
    expect(plain?.recommended?.reason).toBe('Barbara recommends this option.');
  });

  it('ignores a recommendation that maps to no choice', () => {
    const d = deskDecisionFor(input('approval', 'large_merge', { ada: { text: 'maybe merge it later' } }));
    expect(d?.recommended?.by).toBe('rule');
  });

  it('gives a question without options complete choices (no free text needed)', () => {
    const d = deskDecisionFor(input('question', null, { options: [] }));
    expect(d?.choices.map((ch) => ch.id)).toEqual(['own_judgement', 'dismiss']);
    expect(d?.recommended?.choiceId).toBe('own_judgement');
  });

  it('gives a legacy parked loop without options its card choices', () => {
    const d = deskDecisionFor(input('escalation', 'loop_parked', { options: [] }));
    expect(d?.choices.map((ch) => ch.id)).toEqual(['to_ba', 'retry', 'cancel_card']);
    expect(d?.recommended?.choiceId).toBe('to_ba');
  });

  it('reports the passkey only from the input, never on its own', () => {
    const without = deskDecisionFor(input('approval', 'large_merge'));
    const withKey = deskDecisionFor(input('approval', 'large_merge', { passkey: true }));
    expect(without?.choices.find((c) => c.id === 'approved')?.passkey).toBe(false);
    expect(withKey?.choices.find((c) => c.id === 'approved')?.passkey).toBe(true);
  });

  it('always offers run CI, a CI fix card and leave it; recommends the fix card when the streak offers it', () => {
    const repos = [{ repoName: 'web', commit: 'abc', state: 'failed', link: '' }];
    const off = deskDecisionFor(input('alert', 'ci_blocked', { isDecision: true, data: { repos } }));
    expect(off?.choices.map((c) => c.id)).toEqual(['run_ci', 'fix_card', 'acknowledged']);
    expect(off?.recommended?.choiceId).toBe('run_ci');
    expect(off?.recommended?.reason).toContain('web');
    const on = deskDecisionFor(input('alert', 'ci_blocked', { isDecision: true, ciFixCard: true }));
    expect(on?.recommended?.choiceId).toBe('fix_card');
  });

  it('gives a DevOps request Allow once, Always allow (when offered) and Reject', () => {
    const plain = deskDecisionFor(input('approval', 'devops'));
    expect(plain?.choices.map((c) => c.id)).toEqual(['once', 'rejected']);
    expect(plain?.recommended?.choiceId).toBe('once');
    const both = deskDecisionFor(input('approval', 'devops', { data: { allowAlways: true } }));
    expect(both?.choices.map((c) => c.id)).toEqual(['once', 'always', 'rejected']);
    expect(both?.choices.find((c) => c.id === 'always')?.effect).toEqual({
      via: 'resolve',
      resolution: 'approved',
      scope: 'always',
    });
    const docker = deskDecisionFor(
      input('approval', 'devops', { data: { allowOnce: false, devopsSwitch: 'allowDocker' } }),
    );
    expect(docker?.choices.map((c) => c.label)).toEqual(['Turn on Docker', 'Reject']);
    expect(docker?.recommended?.choiceId).toBe('always');
  });

  it('a DevOps request with nothing to allow still has two choices: Reject (recommended) and Not needed', () => {
    const none = deskDecisionFor(input('approval', 'devops', { data: { allowOnce: false } }));
    expect(none?.choices.map((c) => c.id)).toEqual(['rejected', 'dismiss']);
    expect(none?.recommended).toMatchObject({ choiceId: 'rejected', by: 'rule' });
    expect(none?.choices.length).toBeGreaterThanOrEqual(deskChoiceMin('approval', 'devops'));
  });

  it('recommends a tool on the trusted list and declines one off it', () => {
    expect(deskDecisionFor(input('tool', null, { data: { onList: true } }))?.recommended?.choiceId).toBe(
      'approved',
    );
    expect(deskDecisionFor(input('tool', null, { data: { onList: false } }))?.recommended?.choiceId).toBe(
      'rejected',
    );
  });
});

describe('optional notes', () => {
  it('a send back, a QA send back and a phase reopen need no text; the default is recorded', () => {
    expect(ApprovalSendBackRequestSchema.parse({})).toEqual({ comment: DESK_DEFAULT_NOTE.sendBack });
    expect(ApprovalSendBackRequestSchema.parse({ comment: '  ' })).toEqual({
      comment: DESK_DEFAULT_NOTE.sendBack,
    });
    expect(ApprovalSendBackRequestSchema.parse({ comment: 'Missing X' })).toEqual({ comment: 'Missing X' });
    expect(QaSendBackRequestSchema.parse({})).toEqual({ comment: DESK_DEFAULT_NOTE.sendBack });
    expect(ReopenPhaseRequestSchema.parse({})).toEqual({ reason: DESK_DEFAULT_NOTE.reopen });
  });
});

describe('choices a creator stores', () => {
  it.each(['loop_parked', 'repeat_question', 'repeat_loop', 'conflict_unresolved'])(
    '%s: the registry buttons as options, a recommended one and a one-line reason',
    (subkind) => {
      const stored = deskStoredChoices('escalation', subkind);
      expect(stored).not.toBeNull();
      const s = stored as NonNullable<typeof stored>;
      expect(s.options.length).toBeGreaterThanOrEqual(2);
      expect(s.options.map((o) => o.id)).toContain(s.recommendation);
      expect(s.recommendationReason.length).toBeGreaterThan(0);
      expect(s.recommendationReason).not.toContain('\n');
      // the stored item reads back with the same buttons, now recommended by the asker
      const d = deskDecisionFor(
        input('escalation', subkind, {
          options: s.options,
          recommendation: s.recommendation,
          recommendationReason: s.recommendationReason,
        }),
      );
      expect(d?.choices.map((c) => c.id)).toEqual(s.options.map((o) => o.id));
      expect(d?.recommended).toEqual({
        choiceId: s.recommendation,
        reason: s.recommendationReason,
        by: 'asker',
      });
    },
  );

  it('a parked loop stores to_ba / retry / cancel_card and recommends to_ba', () => {
    expect(deskStoredChoices('escalation', 'loop_parked')).toMatchObject({
      options: [{ id: 'to_ba' }, { id: 'retry' }, { id: 'cancel_card' }],
      recommendation: 'to_ba',
    });
  });

  it('a repository conflict (no card) stores its own subset; its buttons are those options, recommended', () => {
    const stored = [
      { id: 'resolved', label: 'I resolved it: carry on' },
      { id: 'retry', label: 'Let DevOps try again' },
    ];
    const d = deskDecisionFor(
      input('escalation', 'conflict_unresolved', {
        options: stored,
        recommendation: 'retry',
        recommendationReason: 'DevOps tries once more on the latest branch.',
      }),
    );
    expect(d?.choices.map((c) => c.id)).toEqual(['resolved', 'retry']);
    expect(d?.recommended).toMatchObject({ choiceId: 'retry', by: 'asker' });
    // a legacy item stored with options [] still gets all three buttons on read
    const legacy = deskDecisionFor(input('escalation', 'conflict_unresolved', { options: [] }));
    expect(legacy?.choices.map((c) => c.id)).toEqual(['resolved', 'retry', 'cancel_card']);
  });

  it('no stored choices for an entry whose choices are not answers', () => {
    expect(deskStoredChoices('approval', 'large_merge')).toBeNull();
  });

  it('a batch question can carry a one-line reason for its recommendation', () => {
    expect(
      BatchAskDataSchema.parse({
        question: 'Which?',
        options: ['a', 'b'],
        recommend: 1,
        why: 'Matches the ticket.',
      }),
    ).toMatchObject({ why: 'Matches the ticket.' });
    expect(BatchAskDataSchema.safeParse({ question: 'Which?', why: 'x'.repeat(201) }).success).toBe(false);
  });
});
