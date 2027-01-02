import { describe, expect, it } from 'vitest';
import {
  type AdaPlanProposal,
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  BootstrapFactsSchema,
  BootstrapSpecSchema,
  BootstrapStepResultSchema,
  canRetry,
  canSkip,
  completePlan,
  failureText,
  jobStateOf,
  nextStepOf,
  type PlanFacts,
  refusedToolText,
  runPlanForStarter,
  STARTERS,
  specFromPlan,
  starterName,
  stepSubtitle,
  stepsNotApplicable,
  toolsNeededBy,
} from '../src/index.ts';

const WS = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const facts: PlanFacts = {
  workstationId: WS,
  computerName: 'Studio',
  repoOwner: 'acme',
  takenKeys: [],
  seats: 3,
};
const booking: AdaPlanProposal = {
  kind: 'plan',
  name: 'Salon bookings',
  key: 'BOOK',
  builtWith: {
    pick: { id: 'nextjs', reason: 'Pages, sign-in and payments in one app.' },
    alternatives: [
      { id: 'astro', reason: 'If it is mostly pages.' },
      { id: 'django', reason: 'If you prefer Python.' },
    ],
  },
  repository: 'new',
  crew: { preset: 'product', reason: 'People will pay for it.' },
  firstCards: [{ title: 'Booking page', description: 'Pick a service and a time.' }],
};
function spec() {
  const r = completePlan(booking, facts);
  if (!r.ok) throw new Error(r.reason);
  return specFromPlan(r.plan);
}
const steps = (states: string[]) =>
  BOOTSTRAP_STEPS.map((key, i) => ({ key, state: (states[i] ?? 'waiting') as never }));

describe('derive', () => {
  it('job state follows the steps', () => {
    expect(jobStateOf(steps([]))).toBe('running');
    expect(jobStateOf(steps(['done', 'failed']))).toBe('failed');
    expect(jobStateOf(steps(Array(8).fill('done')))).toBe('done');
    expect(jobStateOf(steps(['done', 'skipped', 'done', 'done', 'done', 'skipped', 'done', 'done']))).toBe(
      'done',
    );
  });
  it('next step is the first not done or skipped', () => {
    expect(nextStepOf(steps(['done', 'done', 'skipped']))?.key).toBe('starter');
    expect(nextStepOf(steps(Array(8).fill('done')))).toBeNull();
  });
  it('retry only from failed; skip only tools and testcopy and only from failed', () => {
    expect(canRetry({ state: 'failed' })).toBe(true);
    expect(canRetry({ state: 'running' })).toBe(false);
    expect(canSkip({ key: 'tools', state: 'failed' })).toBe(true);
    expect(canSkip({ key: 'testcopy', state: 'failed' })).toBe(true);
    expect(canSkip({ key: 'tools', state: 'running' })).toBe(false);
    for (const k of ['project', 'repository', 'starter', 'commit', 'crew', 'handover'] as const)
      expect(canSkip({ key: k, state: 'failed' })).toBe(false);
  });
});

describe('specFromPlan and not applicable steps', () => {
  it('a code plan applies to every step', () => {
    const s = spec();
    expect(BootstrapSpecSchema.safeParse(s).success).toBe(true);
    expect(s.repository.kind).toBe('github');
    expect(s.starter.id).toBe('nextjs');
    expect(s.tools.length).toBeGreaterThan(0);
    expect(stepsNotApplicable(s)).toEqual([]);
  });
  it('no code, existing code, empty starter and no tools', () => {
    const s = spec();
    expect(stepsNotApplicable({ ...s, repository: { kind: 'none' } })).toEqual([
      'repository',
      'tools',
      'starter',
      'commit',
      'testcopy',
    ]);
    const existing = {
      ...s,
      repository: { kind: 'existing' as const, remote: 'https://github.com/a/b', name: 'a/b' },
    };
    expect(stepsNotApplicable(existing)).toEqual(['starter', 'commit']);
    expect(stepsNotApplicable({ ...existing, starter: { id: null } })).toEqual([
      'starter',
      'commit',
      'testcopy',
    ]);
    expect(stepsNotApplicable({ ...s, starter: { id: 'empty' }, tools: [] })).toEqual(['tools', 'testcopy']);
    expect(stepsNotApplicable({ ...s, tools: [] })).toEqual(['tools']);
  });
});

describe('facts and results', () => {
  it('refuses unknown keys, long values and absolute paths', () => {
    expect(BootstrapFactsSchema.safeParse({ token: 'x' }).success).toBe(false);
    expect(BootstrapFactsSchema.safeParse({ localFolder: '/home/me/x' }).success).toBe(false);
    expect(BootstrapFactsSchema.safeParse({ localFolder: '~/guildwise/x' }).success).toBe(true);
    expect(BootstrapFactsSchema.safeParse({ repoFullName: 'a'.repeat(201) }).success).toBe(false);
  });
  it('a failed result needs a known code', () => {
    expect(
      BootstrapStepResultSchema.safeParse({ ok: false, code: 'download_failed', facts: {} }).success,
    ).toBe(true);
    expect(BootstrapStepResultSchema.safeParse({ ok: false, code: 'boom', facts: {} }).success).toBe(false);
  });
});

describe('words', () => {
  const s = spec();
  it('every code has a title and a body', () => {
    for (const code of [
      'download_failed',
      'checksum_failed',
      'tool_unsupported',
      'tool_not_allowed',
      'tools_declined',
      'tool_install_failed',
      'not_signed_in',
      'no_default_owner',
      'outside_limit',
      'repo_exists_other',
      'folder_exists',
      'create_refused',
      'clone_failed',
      'created_not_copied',
      'created_not_added',
      'starter_failed',
      'starter_timeout',
      'no_identity',
      'push_refused',
      'origin_unreachable',
      'repo_not_empty',
      'start_failed',
      'env_tool_declined',
      'env_approval_expired',
      'env_needs_access',
      'env_not_ready',
      'hire_refused',
      'runner_offline',
      'runner_too_old',
      'runner_lost',
      'key_taken',
      'no_ba',
      'no_workstation',
      'internal',
    ] as const) {
      const t = failureText(code, { toolId: 'playwright-browser', exitCode: 1 }, s, 'Studio');
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.body.length).toBeGreaterThan(0);
    }
  });
  it('a repository made on GitHub but not copied says so, and never that nothing was changed', () => {
    expect(failureText('created_not_copied', { repoFullName: 'acme/coffee-corner' }, s, 'Studio')).toEqual({
      title: 'acme/coffee-corner was created on GitHub but could not be copied to Studio.',
      body: 'Try again.',
    });
  });
  it('a repository made but not added to the project says it exists and that Try again is safe', () => {
    const t = failureText('created_not_added', { repoFullName: 'acme/shop' }, s, 'Studio');
    expect(t).toEqual({
      title: 'acme/shop exists, but Guildwise could not add it to the project.',
      body: 'Try again: it is safe and does not make a second repository. If it happens again, ask the DevOps engineer to look.',
    });
    expect(`${t.title} ${t.body}`).not.toMatch(/was not created|Nothing was changed/);
  });
  it('a refusal before anything was made keeps its words', () => {
    expect(failureText('create_refused', { repoFullName: 'acme/shop' }, s, 'Studio')).toEqual({
      title: 'acme/shop was not created.',
      body: 'Nothing was changed. Try again, or ask the DevOps engineer to look.',
    });
  });
  it('the download failure follows np-07, with and without percent', () => {
    const withPercent = failureText(
      'download_failed',
      { toolId: 'playwright-browser', percent: 61 },
      s,
      'Studio',
    );
    expect(withPercent).toEqual({
      title: 'The browser for tests did not download.',
      body: 'The connection dropped at 61%. Nothing is broken; the other tools are installed.',
    });
    expect(failureText('download_failed', { toolId: 'playwright-browser' }, s, 'Studio').body).toBe(
      'The download stopped. Nothing is broken; the other tools are installed.',
    );
  });
  it('a Not now to a tool the starter needs says the setup stops there; without a starter only the test copy goes', () => {
    const name = starterName(s);
    expect(toolsNeededBy(s)).toBe(name);
    expect(refusedToolText('Node.js', name)).toBe(BOOTSTRAP_WORDS.refusedToolRequired('Node.js', name));
    expect(refusedToolText('Node.js', undefined)).toBe(BOOTSTRAP_WORDS.refusedToolOptional('Node.js'));
    expect(failureText('tools_declined', { toolId: 'playwright-browser' }, s, 'Studio')).toEqual({
      title: 'The browser for tests was declined.',
      body: BOOTSTRAP_WORDS.refusedToolRequired('browser for tests', name),
    });
    const existing = {
      ...s,
      repository: { kind: 'existing' as const, remote: 'https://github.com/a/b', name: 'a/b' },
    };
    expect(toolsNeededBy(existing)).toBeUndefined();
    expect(failureText('tools_declined', {}, existing, 'Studio').body).toBe(
      'Skip it for now, or try again and say yes on the Desk.',
    );
  });
  it('a no on the test copy hold names the copy when no tool is named, and the tool when one is', () => {
    expect(failureText('env_tool_declined', {}, s, 'Studio').title).toBe(
      'You said no to preparing the test copy on Studio.',
    );
    expect(failureText('env_tool_declined', { toolId: 'playwright-browser' }, s, 'Studio').title).toBe(
      'You said no to installing browser for tests on Studio.',
    );
  });
  it('a hold nobody answered within 24 hours says so, and never that it was declined', () => {
    const t = failureText('env_approval_expired', {}, s, 'Studio');
    expect(t).toEqual({
      title: 'Nobody answered the approval for the test copy on Studio within 24 hours.',
      body: 'Press Try again to be asked again, or skip and start the test copy later.',
    });
    expect(`${t.title} ${t.body}`).not.toMatch(/said no/);
  });
  it('a check that needs access the Desk cannot approve names that it must be fixed on the computer', () => {
    const t = failureText('env_needs_access', {}, s, 'Studio');
    expect(t.title).toBe('The test copy cannot start: Studio needs access it cannot ask for on the Desk.');
    expect(t.body).toMatch(/on the computer itself/);
  });
  it('the handover line names the analyst and has no pronoun', () => {
    const four = { ...s, firstCards: Array(4).fill(s.firstCards[0]) };
    expect(stepSubtitle('handover', four, { computer: 'Studio', ba: 'Margaret' })).toBe(
      'Margaret writes the first four cards',
    );
  });
});

describe('runPlanForStarter', () => {
  it('maps each starter; the empty one has nothing to start', () => {
    for (const st of STARTERS) {
      const plan = runPlanForStarter(st, '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d02', 'app');
      if (st.id === 'empty') expect(plan).toBeNull();
      else {
        expect(plan?.services).toHaveLength(1);
        expect(plan?.services[0]?.cmd.join(' ').replaceAll('${port}', '')).not.toContain('{port}');
        if (st.start.kind === 'http') expect(plan?.services[0]?.health.kind).toBe('http');
      }
    }
  });
});
