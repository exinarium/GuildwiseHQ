import {
  APP_DRAFT_EXAMPLES,
  APP_DRAFT_JSON_MARKER,
  APP_DRAFT_MESSAGE_TAG,
  type AppDraftPayload,
  AppDraftRunResultSchema,
  AppDraftSchema,
  LEAVE_REQUEST_EXAMPLE,
} from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { MockAdapter } from '../src/adapters/mock.ts';
import type { RuntimeAdapter } from '../src/adapters/types.ts';
import { AppDraftRuns, appDraftResultFromText, runAppDraft } from '../src/app-draft/draft.ts';
import { renderAppDraftInstructions, renderAppDraftPrompt } from '../src/app-draft/instructions.ts';
import { MOCK_APP_QUESTION } from '../src/app-draft/mock-drafts.ts';
import { MockRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const WS = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
let n = 0;
function payload(description: string, over: Partial<AppDraftPayload> = {}): AppDraftPayload {
  n += 1;
  return {
    requestId: `5b1c3a77-0d0e-4c41-9e83-6b3f0f2a1c${String(n).padStart(2, '0')}`,
    draftId: '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0',
    attempt: 1,
    ada: { agentId: '11111111-2222-4333-8444-555555555555', name: 'Ada', runtime: 'mock', model: 'mock' },
    description,
    tweaks: [],
    exchanges: [],
    previous: null,
    facts: {
      workstationId: WS,
      computerName: 'Studio',
      formId: '33333333-3333-4333-8333-333333333333',
      project: { id: '44444444-4444-4444-8444-444444444444', name: 'Firm' },
      members: [],
      workflows: [{ key: 'support', name: 'Support' }],
    },
    ...over,
  };
}

function setup() {
  const paths = runnerPaths(tmp());
  const adapters = new Map<string, RuntimeAdapter>([
    ['mock', new MockAdapter(MockRuntimeConfigSchema.parse({ enabled: true }), paths)],
  ]);
  return { paths, adapters };
}

describe('app.draft with the mock runtime', () => {
  it.each([LEAVE_REQUEST_EXAMPLE, ...APP_DRAFT_EXAMPLES.map((e) => e.text)])(
    'gives a checked draft for "%s"',
    async (text) => {
      const r = await runAppDraft(setup(), payload(text));
      expect(AppDraftRunResultSchema.safeParse(r).success).toBe(true);
      if (r.outcome !== 'draft') throw new Error(JSON.stringify(r));
      expect(r.draft.questions.some((q) => q.kind === 'storage')).toBe(true);
    },
  );

  it('a vague description gives a question, an answered one gives a draft', async () => {
    const deps = setup();
    const q = await runAppDraft(deps, payload('something [mock:vague]'));
    expect(q).toMatchObject({ outcome: 'question', question: MOCK_APP_QUESTION });
    const r = await runAppDraft(
      deps,
      payload('something [mock:vague]', {
        exchanges: [{ question: MOCK_APP_QUESTION, answer: 'Leave for staff' }],
      }),
    );
    expect(r.outcome).toBe('draft');
  });

  it('an unknown person becomes a question, not a name', async () => {
    const r = await runAppDraft(setup(), payload(`${LEAVE_REQUEST_EXAMPLE} [mock:unknown-person]`));
    if (r.outcome !== 'draft') throw new Error(JSON.stringify(r));
    expect(r.draft.questions.map((q) => q.key)).toContain('approver:s2');
  });

  it.each([
    ['not json', '[mock:bad-json]'],
    ['the wrong shape', '[mock:bad-shape]'],
    ['an invalid form', '[mock:bad-form]'],
    ['an invalid journey', '[mock:bad-journey]'],
    ['an empty answer', '[mock:empty]'],
    ['a secret', '[mock:secret]'],
  ])('%s is a failed answer, never part of a draft', async (_n, hook) => {
    const r = await runAppDraft(setup(), payload(`${LEAVE_REQUEST_EXAMPLE} ${hook}`));
    expect(r).toMatchObject({ outcome: 'failed', code: 'bad_output' });
  });

  it('a bad first answer is repaired in one more round with the reason', async () => {
    const r = await runAppDraft(setup(), payload(`${LEAVE_REQUEST_EXAMPLE} [mock:bad-once]`));
    expect(r.outcome).toBe('draft');
  });

  it('a bad answer twice is bad_output and there is never a third round', async () => {
    const deps = setup();
    const mock = deps.adapters.get('mock') as MockAdapter;
    const spy = vi.spyOn(mock, 'startChat');
    const r = await runAppDraft(deps, payload(`${LEAVE_REQUEST_EXAMPLE} [mock:bad-json]`));
    expect(r).toMatchObject({ outcome: 'failed', code: 'bad_output' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(spy.mock.calls[1]?.[0].message)).toContain('Your last answer was refused');
  });

  it('a good first answer takes one round only', async () => {
    const deps = setup();
    const spy = vi.spyOn(deps.adapters.get('mock') as MockAdapter, 'startChat');
    await runAppDraft(deps, payload(LEAVE_REQUEST_EXAMPLE));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a runtime that is not set up fails as unavailable', async () => {
    const r = await runAppDraft(
      setup(),
      payload('An app', { ada: { ...payload('x').ada, runtime: 'nope' } }),
    );
    expect(r).toMatchObject({ outcome: 'failed', code: 'runtime_unavailable' });
  });

  it('a signed-out account is reported as signed out', async () => {
    const deps = setup();
    const mock = deps.adapters.get('mock') as RuntimeAdapter;
    mock.accountGate = () => ({ state: 'login' }) as never;
    const r = await runAppDraft(deps, payload('An app'));
    expect(r).toMatchObject({ outcome: 'failed', code: 'signed_out' });
  });
});

describe('appDraftResultFromText', () => {
  it('refuses a question that does not start with the plan words', () => {
    const r = appDraftResultFromText(payload('x'), `${APP_DRAFT_JSON_MARKER}\n{"question":"What is it?"}`);
    expect(r.outcome).toBe('failed');
  });
  it('refuses text with no marker', () => {
    expect(appDraftResultFromText(payload('x'), 'hello').outcome).toBe('failed');
  });
});

describe('AppDraftRuns', () => {
  it('refuses an invalid request without running', async () => {
    const r = await new AppDraftRuns(setup()).run({ nope: true });
    expect(r).toMatchObject({ outcome: 'failed', code: 'error' });
  });
  it('a resent command awaits the same run, and a run can be cancelled', async () => {
    const runs = new AppDraftRuns(setup());
    const p = payload(`${LEAVE_REQUEST_EXAMPLE} [mock:slow]`);
    const a = runs.run(p);
    const b = runs.run(p);
    expect(runs.cancel({ requestId: p.requestId })).toEqual({ cancelled: true });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(ra).toMatchObject({ outcome: 'failed', code: 'cancelled' });
    expect(runs.cancel({ requestId: p.requestId })).toEqual({ cancelled: false });
  });
});

describe('prompt', () => {
  it('carries the tag, the facts and the previous draft', () => {
    const p = payload('An app', { tweaks: ['Add a phone field'] });
    const text = renderAppDraftPrompt(p);
    expect(text.startsWith(APP_DRAFT_MESSAGE_TAG)).toBe(true);
    expect(text).toContain('Add a phone field');
    expect(text).toContain(p.facts.formId);
  });
});

describe('instructions', () => {
  it('show the JSON Schema and one complete valid example, and the example passes the checker', () => {
    const text = renderAppDraftInstructions();
    expect(text).toContain('"$schema"');
    expect(text).toContain('"firstStepId"');
    expect(text).toContain('One complete valid answer');
    expect(text).toContain('Client onboarding');
    const json = text.slice(text.lastIndexOf('```json') + 7, text.lastIndexOf('```')).trim();
    expect(AppDraftSchema.safeParse(JSON.parse(json)).success).toBe(true);
  });
});
