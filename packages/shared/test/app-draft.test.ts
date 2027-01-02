import { describe, expect, it } from 'vitest';
import {
  APP_DRAFT_EXAMPLES,
  APP_DRAFT_JSON_MARKER,
  APP_DRAFT_LIMITS,
  type AppDraftFacts,
  applyAppDraftAnswers,
  approverName,
  cardsAndScreenRows,
  cardsAndScreens,
  carryAnswers,
  checkAppDraft,
  LEAVE_REQUEST_EXAMPLE,
  parseAppDraftAnswer,
  sampleAppDraft,
  whoDoesWhat,
} from '../src/app-draft/index.ts';
import { JourneyStepSchema } from '../src/journeys/schema.ts';
import { validateJourney } from '../src/journeys/validate.ts';

const U1 = '11111111-1111-4111-8111-111111111111';
const FACTS: AppDraftFacts = {
  workstationId: '22222222-2222-4222-8222-222222222222',
  computerName: 'Laptop',
  formId: '33333333-3333-4333-8333-333333333333',
  project: { id: '44444444-4444-4444-8444-444444444444', name: 'Firm' },
  members: [{ userId: U1, name: 'Sam' }],
  workflows: [{ key: 'support', name: 'Support' }],
};
const CONN = '55555555-5555-4555-8555-555555555555';
const texts = [LEAVE_REQUEST_EXAMPLE];

describe('step kinds', () => {
  it('stays in step with the limits catalogue (a new kind needs a new look)', () => {
    expect(JourneyStepSchema.options.map((o) => o.shape.kind.value).sort()).toEqual([
      'gate',
      'pr_review',
      'send_message',
      'wait',
      'webhook_call',
      'workflow',
    ]);
  });
});

describe('checkAppDraft', () => {
  const descriptions = [LEAVE_REQUEST_EXAMPLE, ...APP_DRAFT_EXAMPLES.map((e) => e.text)];
  for (const d of descriptions) {
    it(`accepts the draft for "${d.slice(0, 30)}" and it runs after the answers`, () => {
      const r = checkAppDraft(sampleAppDraft(d, FACTS), FACTS, [d]);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.draft.questions.some((q) => q.kind === 'storage')).toBe(true);
      const answers: Parameters<typeof applyAppDraftAnswers>[1] = {
        storage: { kind: 'storage', connectionId: CONN },
      };
      for (const q of r.draft.questions) {
        if (q.kind === 'approver') answers[q.key] = { kind: 'approver', approver: { kind: 'project_owner' } };
        if (q.kind === 'workflow') answers[q.key] = { kind: 'workflow', workflowKey: 'support' };
      }
      const a = applyAppDraftAnswers(r.draft, answers);
      expect(a.open).toEqual([]);
      expect(a.form.settings.answersDestination.connectionId).toBe(CONN);
      const v = validateJourney(a.journey, {
        enabledWorkflowKeys: ['support'],
        publishedFormIds: [FACTS.formId],
      });
      expect(v.errors).toEqual([]);
    });
  }

  it('lists the leave limits and draws no data table panel', () => {
    const r = checkAppDraft(sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS), FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    expect(r.draft.cannotDo.map((c) => c.limit)).toEqual([
      'form_answer_condition',
      'manager_of_person',
      'calendar',
      'messaging',
    ]);
    expect(Object.keys(APP_DRAFT_LIMITS)).toContain('data_table');
    expect(cardsAndScreens(r.draft).join('|')).not.toMatch(/table/i);
  });

  it('forces the reserved form id and clears storage ids', () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    const s = d.journey.steps[0];
    if (s?.kind === 'wait' && s.waitFor?.kind === 'form') s.waitFor.formId = CONN;
    d.form.settings.answersDestination.connectionId = CONN;
    const r = checkAppDraft(d, FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    const w = r.draft.journey.steps[0];
    expect(w?.kind === 'wait' && w.waitFor?.kind === 'form' && w.waitFor.formId).toBe(FACTS.formId);
    expect(r.draft.form.settings.answersDestination.connectionId).toBeNull();
  });

  it('turns an unknown member, workflow and address into questions', () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    d.journey.steps[1] = {
      kind: 'gate',
      id: 's2',
      label: 'Manager approves',
      approver: { kind: 'member', userId: CONN },
    };
    d.journey.steps.push({
      kind: 'workflow',
      id: 's4',
      label: 'Work',
      workflowKey: 'invented',
      fieldsIn: [],
    });
    d.journey.steps.push({
      kind: 'webhook_call',
      id: 's5',
      label: 'Calendar',
      workstationId: null,
      url: 'https://calendar.example/invented',
      method: 'POST',
      headers: [],
      credentialHeaders: [],
      contentType: 'application/json',
      body: '',
    });
    const r = checkAppDraft(d, FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    const keys = r.draft.questions.map((q) => q.key);
    expect(keys).toContain('approver:s2');
    expect(keys).toContain('workflow:s4');
    expect(keys).toContain('text:s5_url');
    const hook = r.draft.journey.steps.find((s) => s.kind === 'webhook_call');
    expect(hook?.kind === 'webhook_call' && hook.url).toBe('');
  });

  it('keeps an address the owner wrote', () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    d.journey.steps.push({
      kind: 'webhook_call',
      id: 's5',
      label: 'Calendar',
      workstationId: null,
      url: 'https://cal.example/x',
      method: 'POST',
      headers: [],
      credentialHeaders: [],
      contentType: 'application/json',
      body: '',
    });
    const r = checkAppDraft(d, FACTS, ['call https://cal.example/x']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.draft.questions.map((q) => q.key)).not.toContain('text:s5_url');
  });

  it('drops the headers, credentials and signing key the model wrote on a web hook', () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    d.journey.steps.push({
      kind: 'webhook_call',
      id: 's5',
      label: 'Calendar',
      workstationId: null,
      url: 'https://cal.example/x',
      method: 'POST',
      headers: [{ name: 'X-Team', value: 'hr' }],
      credentialHeaders: [{ name: 'Authorization', credential: 'payroll_token' }],
      signWith: 'payroll_signing',
      contentType: 'application/json',
      body: '',
    });
    const r = checkAppDraft(d, FACTS, ['call https://cal.example/x']);
    if (!r.ok) throw new Error(r.reason);
    const hook = r.draft.journey.steps.find((s) => s.kind === 'webhook_call');
    if (hook?.kind !== 'webhook_call') throw new Error('no web hook step');
    expect(hook.headers).toEqual([]);
    expect(hook.credentialHeaders).toEqual([]);
    expect(hook.signWith).toBeUndefined();
    expect(hook.url).toBe('https://cal.example/x');
    expect(hook.workstationId).toBe(FACTS.workstationId);
  });

  it('keeps only a whole address the owner wrote, not a shorter part of it', () => {
    const hook = (url: string) => {
      const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
      d.journey.steps.push({
        kind: 'webhook_call',
        id: 's5',
        label: 'Calendar',
        workstationId: null,
        url,
        method: 'POST',
        headers: [],
        credentialHeaders: [],
        contentType: 'application/json',
        body: '',
      });
      const r = checkAppDraft(d, FACTS, ['Tell HR at https://hr.example/api/leave/notify.']);
      if (!r.ok) throw new Error(r.reason);
      const s = r.draft.journey.steps.find((x) => x.kind === 'webhook_call');
      return s?.kind === 'webhook_call' ? s.url : undefined;
    };
    expect(hook('https://hr.example/api/leave/notify')).toBe('https://hr.example/api/leave/notify');
    expect(hook('https://hr.example/api')).toBe('');
    expect(hook('https://hr.example')).toBe('');
  });

  it('drops an escalation to an unknown member on a wait and on a gate deadline, and keeps a known one', () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    const wait = d.journey.steps.find((s) => s.kind === 'wait' && s.waitFor?.kind === 'form');
    if (wait?.kind !== 'wait') throw new Error('no form wait');
    wait.duration = { amount: 3, unit: 'days' };
    wait.onTimeout = { action: 'escalate', to: { kind: 'member', userId: CONN } };
    const gates = d.journey.steps.filter((s) => s.kind === 'gate');
    const [g1, g2] = gates;
    if (g1?.kind !== 'gate' || g2?.kind !== 'gate') throw new Error('the leave draft has two gates');
    g1.deadline = {
      duration: { amount: 2, unit: 'days' },
      onTimeout: { action: 'escalate', to: { kind: 'member', userId: CONN } },
    };
    g2.deadline = {
      duration: { amount: 2, unit: 'days' },
      onTimeout: { action: 'escalate', to: { kind: 'member', userId: U1 } },
    };
    const r = checkAppDraft(d, FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    const out = r.draft.journey.steps;
    const w = out.find((s) => s.id === wait.id);
    expect(w?.kind === 'wait' && w.onTimeout).toEqual({ action: 'escalate' });
    const o1 = out.find((s) => s.id === g1.id);
    expect(o1?.kind === 'gate' && o1.deadline?.onTimeout).toEqual({ action: 'escalate' });
    const o2 = out.find((s) => s.id === g2.id);
    expect(o2?.kind === 'gate' && o2.deadline?.onTimeout).toEqual({
      action: 'escalate',
      to: { kind: 'member', userId: U1 },
    });
  });

  const bad = (name: string, mutate: (d: ReturnType<typeof sampleAppDraft>) => unknown, re: RegExp) =>
    it(`refuses ${name}`, () => {
      const r = checkAppDraft(mutate(sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS)), FACTS, texts);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    });
  bad(
    'a pr_review step',
    (d) => {
      d.journey.steps.push({
        kind: 'pr_review',
        id: 's9',
        label: 'Review',
        source: { from: 'previous_card' },
      });
      return d;
    },
    /cannot use/,
  );
  bad(
    'a send_message step (the owner adds it in the designer)',
    (d) => {
      (d.journey.steps as unknown[]).push({
        kind: 'send_message',
        id: 's9',
        label: 'Message',
        subject: 'Hi',
        body: 'Hello',
      });
      return d;
    },
    /cannot use/,
  );
  bad(
    'a web hook wait',
    (d) => {
      d.journey.steps.push({
        kind: 'wait',
        id: 's9',
        label: 'Hook',
        waitFor: { kind: 'webhook', triggerId: null },
      });
      return d;
    },
    /web hook/,
  );
  bad(
    'a condition on a form answer',
    (d) => {
      (d.journey.handoffs[0] as { condition?: unknown }).condition = {
        source: 'form',
        field: 'days',
        op: 'gte',
        value: 5,
      };
      return d;
    },
    /wrong shape/,
  );
  bad(
    'an approver kind "manager"',
    (d) => {
      (d.journey.steps[1] as { approver?: unknown }).approver = { kind: 'manager' };
      return d;
    },
    /wrong shape/,
  );
  bad(
    'a duplicate field id',
    (d) => {
      d.form.fields.push({ ...d.form.fields[0] } as never);
      return d;
    },
    /form is not valid/,
  );
  bad(
    'a missing confirmation text',
    (d) => {
      (d.form.settings as { confirmationText?: string }).confirmationText = '';
      return d;
    },
    /wrong shape/,
  );
  bad(
    'a secret',
    (d) => {
      d.summary = 'password: hunter2hunter2 and key sk-abcdefghijklmnopqrstuvwxyz123456';
      return d;
    },
    /password or key/,
  );
  bad(
    'an error no question resolves',
    (d) => {
      d.journey.firstStepId = 'nope';
      return d;
    },
    /journey is not valid/,
  );
  bad('a non-object', () => 'text', /wrong shape/);
});

describe('parseAppDraftAnswer', () => {
  it('reads the last marker block, fenced or not', () => {
    expect(parseAppDraftAnswer('no marker')).toBeNull();
    expect(parseAppDraftAnswer(`${APP_DRAFT_JSON_MARKER}\nnot json`)).toBeNull();
    expect(parseAppDraftAnswer(`${APP_DRAFT_JSON_MARKER}\n[1]`)).toBeNull();
    expect(parseAppDraftAnswer(`${APP_DRAFT_JSON_MARKER}\n{"question":"I need to know x"}`)).toEqual({
      kind: 'question',
      question: 'I need to know x',
    });
    expect(
      parseAppDraftAnswer(
        `${APP_DRAFT_JSON_MARKER}\n{"a":1}\n${APP_DRAFT_JSON_MARKER}\n\`\`\`json\n{"b":2}\n\`\`\``,
      ),
    ).toEqual({
      kind: 'draft',
      raw: { b: 2 },
    });
  });
});

describe('parseAppDraftAnswer tolerance', () => {
  it('ignores a closing brace too many and text after the object', () => {
    const m = APP_DRAFT_JSON_MARKER;
    expect(parseAppDraftAnswer(`${m}\n{"a":{"b":"}"}}}`)).toEqual({ kind: 'draft', raw: { a: { b: '}' } } });
    expect(parseAppDraftAnswer(`${m}\n{"a":1}\nHope this helps {x}`)).toEqual({
      kind: 'draft',
      raw: { a: 1 },
    });
    expect(parseAppDraftAnswer(`${m}\n{"a":1`)).toBeNull();
  });
});

describe('form wait defaults', () => {
  it('gives a form wait without a duration 7 days and the reminder', () => {
    const text = APP_DRAFT_EXAMPLES[0]?.text ?? '';
    const draft = sampleAppDraft(text, FACTS);
    for (const s of draft.journey.steps)
      if (s.kind === 'wait' && s.waitFor?.kind === 'form') {
        delete s.duration;
        delete s.onTimeout;
      }
    const r = checkAppDraft(draft, FACTS, [text]);
    if (!r.ok) throw new Error(r.reason);
    const waits = r.draft.journey.steps.filter((s) => s.kind === 'wait' && s.waitFor?.kind === 'form');
    expect(waits.length).toBeGreaterThan(0);
    for (const w of waits)
      expect(w).toMatchObject({
        duration: { amount: 7, unit: 'days' },
        onTimeout: { action: 'remind', maxReminders: 3, afterLast: 'escalate' },
      });
  });
});

describe('answers and panels', () => {
  const r = checkAppDraft(sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS), FACTS, texts);
  if (!r.ok) throw new Error(r.reason);
  const draft = r.draft;

  it('carries only the answers that still apply', () => {
    const old = {
      'approver:s2': { kind: 'approver', approver: { kind: 'project_owner' } },
      'approver:gone': { kind: 'approver', approver: { kind: 'project_owner' } },
      storage: { kind: 'text', text: 'wrong kind' },
    } as const;
    expect(Object.keys(carryAnswers(old as never, draft))).toEqual(['approver:s2']);
  });

  it('names only people and workflows it was given', () => {
    const rows = whoDoesWhat(draft, { members: [], workflows: [] });
    expect(rows.map((x) => x.who)).toContain('Not chosen yet');
    expect(rows.map((x) => x.who)).toContain('Project owner');
    const answered = applyAppDraftAnswers(draft, {
      'approver:s2': { kind: 'approver', approver: { kind: 'member', userId: U1 } },
    });
    const named = whoDoesWhat(
      { ...draft, journey: answered.journey },
      { members: FACTS.members, workflows: [] },
    );
    expect(named.map((x) => x.who)).toContain('Sam');
  });
});

describe('checkAppDraft drops a logo image and a playbook', () => {
  const withWorkflow = () => {
    const d = sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS);
    d.journey.steps.push({
      kind: 'workflow',
      id: 's9',
      label: 'Book it',
      workflowKey: 'support',
      fieldsIn: [],
    } as never);
    return d;
  };

  it('clears settings.logo and a workflow step playbook the draft set', () => {
    const d = withWorkflow();
    d.form.settings.logo = { imageId: CONN, alt: 'Logo' };
    const s9 = d.journey.steps.find((s) => s.id === 's9');
    if (s9?.kind === 'workflow') s9.playbook = { key: 'pb', name: 'PB' };
    const r = checkAppDraft(d, FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    expect(r.draft.form.settings.logo).toBeNull();
    const out = r.draft.journey.steps.find((s) => s.id === 's9');
    expect(out?.kind).toBe('workflow');
    expect(out && 'playbook' in out).toBe(false);
  });

  it('changes nothing else', () => {
    const plain = withWorkflow();
    const set = withWorkflow();
    set.form.settings.logo = { imageId: CONN, alt: 'Logo' };
    const s9 = set.journey.steps.find((s) => s.id === 's9');
    if (s9?.kind === 'workflow') s9.playbook = { key: 'pb', name: 'PB' };
    expect(checkAppDraft(set, FACTS, texts)).toEqual(checkAppDraft(plain, FACTS, texts));
  });

  it('leaves a draft without them as it was', () => {
    const r = checkAppDraft(withWorkflow(), FACTS, texts);
    if (!r.ok) throw new Error(r.reason);
    expect(r.draft.form.settings.logo).toBeNull();
    expect(r.draft.journey.steps.some((s) => 'playbook' in s)).toBe(false);
    const s9 = r.draft.journey.steps.find((s) => s.id === 's9');
    expect(s9?.kind === 'workflow' && s9.workflowKey).toBe('support');
  });
});

describe('panel rows', () => {
  const r = checkAppDraft(sampleAppDraft(LEAVE_REQUEST_EXAMPLE, FACTS), FACTS, texts);
  if (!r.ok) throw new Error(r.reason);
  const draft = r.draft;

  it('names approvers in words', () => {
    expect(approverName(undefined, [])).toBe('Not chosen yet');
    expect(approverName({ kind: 'org_owner' }, [])).toBe('Owner');
    expect(approverName({ kind: 'org_role', role: 'owner' }, [])).toBe('Owner');
    expect(approverName({ kind: 'org_role', role: 'admin' }, [])).toBe('Admins');
    expect(approverName({ kind: 'project_owner' }, [])).toBe('Project owner');
    expect(approverName({ kind: 'member', userId: U1 }, FACTS.members)).toBe('Sam');
    expect(approverName({ kind: 'member', userId: CONN }, FACTS.members)).toBe('A member');
  });

  it('gives each who-does-what row a kind', () => {
    const rows = whoDoesWhat(draft, { members: [], workflows: [] });
    expect(rows.find((x) => x.who === 'Project owner')?.kind).toBe('role');
    expect(rows.find((x) => x.who === 'The person on the record')?.kind).toBe('person');
    expect(rows.find((x) => x.who === 'Not chosen yet')?.kind).toBe('unset');
    const answered = applyAppDraftAnswers(draft, {
      'approver:s2': { kind: 'approver', approver: { kind: 'member', userId: U1 } },
    });
    const named = whoDoesWhat(
      { ...draft, journey: answered.journey },
      { members: FACTS.members, workflows: [] },
    );
    expect(named.find((x) => x.who === 'Sam')?.kind).toBe('person');
  });

  it('cards and screens rows carry the same names with a line each', () => {
    const rows = cardsAndScreenRows(draft);
    expect(rows.map((x) => x.name)).toEqual(cardsAndScreens(draft));
    expect(rows[0]?.kind).toBe('form');
    expect(rows.at(-1)?.kind).toBe('run');
    for (const x of rows) expect(x.what.length).toBeGreaterThan(0);
  });
});
