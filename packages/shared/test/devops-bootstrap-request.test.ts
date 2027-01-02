import { describe, expect, it } from 'vitest';
import {
  asDevopsRequestKind,
  BOOTSTRAP_WORDS,
  DEVOPS_FALLBACK,
  DEVOPS_REQUEST_KINDS,
  DevOpsRequestContextSchema,
  DevopsShiftSchema,
  DomainEventSchema,
  devopsNameOr,
  failureText,
  renderDevopsPrompt,
  sentenceStart,
} from '../src/index.ts';
import { U } from './fixtures.ts';

// "Ask the DevOps engineer to look" on a failed Start-the-project step files a DevOps request of kind 'bootstrap'.

describe('the bootstrap kind of DevOps request', () => {
  it('accepts requestKind bootstrap with its job and step', () => {
    const c = DevOpsRequestContextSchema.parse({ requestKind: 'bootstrap', jobId: U.a, step: 'repository' });
    expect(c).toMatchObject({ requestKind: 'bootstrap', jobId: U.a, step: 'repository' });
  });

  it('refuses a bootstrap request without its job or step', () => {
    expect(DevOpsRequestContextSchema.safeParse({ requestKind: 'bootstrap', jobId: U.a }).success).toBe(
      false,
    );
    expect(DevOpsRequestContextSchema.safeParse({ requestKind: 'bootstrap', step: 'tools' }).success).toBe(
      false,
    );
    expect(
      DevOpsRequestContextSchema.safeParse({ requestKind: 'bootstrap', jobId: U.a, step: 'nope' }).success,
    ).toBe(false);
  });

  it('still reads stored contexts of the four older kinds, without the new fields', () => {
    for (const requestKind of ['run', 'recipe', 'run_scan', 'deploy_scan'])
      expect(DevOpsRequestContextSchema.safeParse({ requestKind, projectId: U.b }).success).toBe(true);
    expect(DevOpsRequestContextSchema.safeParse({ route: '/p/WEB' }).success).toBe(true);
    expect(DevOpsRequestContextSchema.safeParse({}).success).toBe(true);
  });

  it('still reads a stored DevOpsRequested event of an older kind, and one of the new kind', () => {
    const event = (context: unknown) => ({
      v: 1,
      id: U.e,
      ts: '2026-10-03T12:00:00.000Z',
      type: 'DevOpsRequested',
      payload: {
        requestId: U.a,
        workstationId: U.b,
        devopsAgentId: U.c,
        threadId: U.a,
        requestedBy: { kind: 'user', id: U.d },
        summary: 'look at it',
        ...(context ? { context } : {}),
      },
    });
    expect(DomainEventSchema.safeParse(event(undefined)).success).toBe(true);
    expect(DomainEventSchema.safeParse(event({ requestKind: 'run_scan', projectId: U.d })).success).toBe(
      true,
    );
    const parsed = DomainEventSchema.parse(event({ requestKind: 'bootstrap', jobId: U.c, step: 'starter' }));
    expect((parsed.payload as { context?: unknown }).context).toEqual({
      requestKind: 'bootstrap',
      jobId: U.c,
      step: 'starter',
    });
    expect(DomainEventSchema.safeParse(event({ requestKind: 'bootstrap' })).success).toBe(false);
  });

  it('knows each kind, and no other', () => {
    expect(DEVOPS_REQUEST_KINDS).toEqual(['run', 'recipe', 'run_scan', 'deploy_scan', 'bootstrap']);
    for (const k of DEVOPS_REQUEST_KINDS) expect(asDevopsRequestKind(k)).toBe(k);
    expect(asDevopsRequestKind('future_kind')).toBeUndefined();
    expect(asDevopsRequestKind(undefined)).toBeUndefined();
  });
});

describe('the DevOps brief of a bootstrap request', () => {
  const shift = {
    requestId: U.a,
    threadId: U.a,
    summary: 'Setting up Website: the step "repository" failed (clone_failed).',
    requestedBy: { kind: 'user', id: U.d, name: 'Sam' },
    workstationName: 'Desk',
    access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
    bootstrap: {
      projectName: 'Website',
      projectKey: 'WEB',
      jobId: U.c,
      step: 'repository',
      stepTitle: 'Create the repository',
      errorCode: 'clone_failed',
      exitCode: 128,
    },
  };

  it('names the project, the job, the step and the error code', () => {
    const text = renderDevopsPrompt(DevopsShiftSchema.parse(shift));
    expect(text).toContain('Website (WEB)');
    expect(text).toContain(`Job: ${U.c}`);
    expect(text).toContain('Create the repository (`repository`)');
    expect(text).toContain('Error code: `clone_failed` (exit code 128)');
  });

  it('an older runner drops the field and still reads the shift (an unknown field too)', () => {
    const older = DevopsShiftSchema.parse({ ...shift, somethingNewer: { a: 1 } });
    expect(older.bootstrap?.jobId).toBe(U.c);
    expect(older).not.toHaveProperty('somethingNewer');
  });
});

describe('the DevOps engineer by name', () => {
  it('uses the name, or "the DevOps engineer" when there is none', () => {
    expect(devopsNameOr('Forge')).toBe('Forge');
    expect(devopsNameOr(null)).toBe(DEVOPS_FALLBACK);
    expect(devopsNameOr('  ')).toBe('the DevOps engineer');
    expect(sentenceStart(DEVOPS_FALLBACK)).toBe('The DevOps engineer');
  });

  it('puts the name on the ask button, the request states and the failure text', () => {
    expect(BOOTSTRAP_WORDS.askDevops('Forge')).toBe('Ask Forge to look');
    expect(BOOTSTRAP_WORDS.askDevops(DEVOPS_FALLBACK)).toBe('Ask the DevOps engineer to look');
    expect(BOOTSTRAP_WORDS.devopsLooking(DEVOPS_FALLBACK)).toBe(
      'The DevOps engineer is looking. You will get a Desk note.',
    );
    expect(BOOTSTRAP_WORDS.devopsFinished('Forge')).toBe('Forge has finished looking. Try again.');
    expect(BOOTSTRAP_WORDS.devopsStopped('Forge')).toBe('Forge could not finish. Try again, or ask again.');
    const spec = {
      projectName: 'Website',
      projectKey: 'WEB',
      repository: { kind: 'none' },
      starter: { id: 'none' },
      tools: [],
    } as never;
    expect(failureText('clone_failed', {}, spec, 'Desk', 'Forge').body).toContain('ask Forge to look');
    const notAdded = failureText('created_not_added', {}, spec, 'Desk', 'Forge').body;
    expect(notAdded).toBe(
      'Try again: it is safe and does not make a second repository. If it happens again, ask Forge to look.',
    );
    expect(failureText('created_not_added', {}, spec, 'Desk').body).toContain(
      'ask the DevOps engineer to look',
    );
    expect(failureText('start_failed', {}, spec, 'Desk').body).toBe(
      'The DevOps engineer can look at why; the team can work without it.',
    );
  });
});
