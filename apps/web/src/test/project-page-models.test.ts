import type { CopyAddressDto } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { addressOf } from '../pages/project/copies.ts';
import { overviewOf } from '../pages/project/overview-model.ts';
import { builtWithOf, codeRowsOf, type StackEnv, toolCardsOf } from '../pages/project/stack-model.ts';
import { type WhereRun, type WhereSite, whereItRuns } from '../pages/project/where-model.ts';

const card = (ref: string) => ({ ref, title: `Title ${ref}` });

describe('overviewOf', () => {
  const base = { projectKey: 'PAW', phases: [], shifts: [], runs: [], devops: null };

  it('a new project: planned cards and the first stage', () => {
    const vm = overviewOf({
      ...base,
      columns: [
        { name: 'Spec', cards: [card('PAW-1'), card('PAW-2')] },
        { name: 'Build', cards: [card('PAW-3'), card('PAW-4'), card('PAW-5')] },
        { name: 'Done', cards: [] },
      ],
    });
    expect(vm.progress).toEqual({
      pct: 0,
      label: 'Current phase',
      name: 'No phase yet',
      line: '5 cards planned · first one in spec',
    });
    expect(vm.nextUp.map((c) => c.ref)).toEqual(['PAW-1', 'PAW-2', 'PAW-3', 'PAW-4']);
    expect(vm.empty).toBe(false);
  });

  it('uses the current phase and counts done cards', () => {
    const vm = overviewOf({
      ...base,
      phases: [
        { name: 'One', status: 'done', number: 1, memberCount: 2, resolvedCount: 2 },
        { name: 'Two', status: 'open', number: 2, memberCount: 24, resolvedCount: 14 },
      ],
      columns: [
        { name: 'Build', cards: [card('PAW-3')] },
        { name: 'Done', cards: [card('PAW-1'), card('PAW-2')] },
      ],
    });
    expect(vm.progress.pct).toBe(58);
    expect(vm.progress.name).toBe('Two');
    expect(vm.progress.line).toBe('2 of 3 cards done');
  });

  it('working now: this project only, and the test copy', () => {
    const vm = overviewOf({
      ...base,
      columns: [{ name: 'Spec', cards: [card('PAW-1')] }],
      shifts: [
        { agentName: 'Ines Park', cardRef: 'PAW-1', stage: 'spec', status: 'running' },
        { agentName: 'Other', cardRef: 'XYZ-1', stage: 'build', status: 'running' },
        { agentName: 'Gone', cardRef: 'PAW-2', stage: 'build', status: 'ended' },
      ],
      runs: [{ state: 'healthy' }],
    });
    expect(vm.working).toEqual([
      { agent: 'Ines Park', initials: 'IP', doing: 'writes PAW-1', to: '/cards/PAW-1' },
      { agent: 'The team', initials: 'TT', doing: 'runs the test copy' },
    ]);
  });

  it('a project with no cards and no phase is empty', () => {
    expect(overviewOf({ ...base, columns: [{ name: 'Spec', cards: [] }] }).empty).toBe(true);
  });
});

const addr = (over: Partial<CopyAddressDto>): CopyAddressDto =>
  ({
    id: 'a1',
    projectId: 'p1',
    kind: 'card',
    card: { id: 'c1', ref: 'PAW-1' },
    url: 'https://paw-1.sams-pc.guildwise.run',
    host: 'paw-1.sams-pc.guildwise.run',
    computerName: 'Sam’s PC',
    state: 'running',
    failure: null,
    canRetry: false,
    updatedAt: '2026-12-17T10:00:00.000Z',
    ...over,
  }) as CopyAddressDto;

describe('addressOf', () => {
  it('matches a card copy by ref and the starter by kind; ignores empty', () => {
    const starter = addr({ id: 's', kind: 'starter', card: null });
    const c = addr({});
    expect(addressOf({ purpose: 'test', cardRef: 'PAW-1' }, [starter, c])).toBe(c);
    expect(addressOf({ purpose: 'manual', cardRef: null }, [starter, c])).toBe(starter);
    expect(addressOf({ purpose: 'test', cardRef: 'PAW-9' }, [starter, c])).toBeNull();
    expect(addressOf({ purpose: 'test', cardRef: 'PAW-1' }, [addr({ state: 'empty' })])).toBeNull();
  });
});

describe('whereItRuns', () => {
  const base = {
    projectKey: 'PAW',
    runs: [] as WhereRun[],
    hasStartSteps: true,
    sites: [] as WhereSite[],
    copies: [] as CopyAddressDto[],
    computers: ['Sam’s PC'],
    devops: 'Atlas',
  };
  const run = (over: Partial<WhereRun>): WhereRun => ({
    id: 'r1',
    workstationId: 'w1',
    cardId: 'c1',
    sources: [{ repoId: 'repo1', repoName: 'shop', branch: 'main', commit: null }],
    createdAt: '2027-01-01T10:00:00.000Z',
    purpose: 'test',
    cardRef: 'PAW-1',
    state: 'healthy',
    expiresAt: null,
    lastError: null,
    ...over,
  });
  const tries = (n: number, over: Partial<WhereRun> = {}) =>
    Array.from({ length: n }, (_, i) =>
      run({
        id: `try-${i + 1}`,
        state: 'failed',
        lastError: `failed try ${i + 1}`,
        createdAt: `2027-01-01T10:0${i}:00.000Z`,
        ...over,
      }),
    );

  it('never live: the drawn words', () => {
    const { cards, everLive } = whereItRuns(base);
    expect(everLive).toBe(false);
    expect(cards.map((c) => [c.title, c.chip.label, c.text])).toEqual([
      ['Test copies', 'Ready', 'One per card, on Sam’s PC. You click through a change before approving it.'],
      ['Test site', 'Later', 'A shared address for people you invite. Not set up yet.'],
      ['Live site', 'Later', 'Atlas offers hosting choices with costs when version 1 is ready.'],
    ]);
  });

  it('no start steps: not set up, with the way to set them up', () => {
    const c = whereItRuns({ ...base, hasStartSteps: false, computers: [] }).cards[0];
    expect(c?.chip.label).toBe('Not set up');
    expect(c?.text).toContain('on your computer');
    expect(c?.action?.to).toBe('/p/PAW/environments#start-steps');
  });

  it('a starting, a running and a failed copy', () => {
    const copies = [addr({})];
    expect(whereItRuns({ ...base, runs: [run({ state: 'starting' })] }).cards[0]?.chip.label).toBe(
      'Starting',
    );
    const running = whereItRuns({ ...base, runs: [run({})], copies }).cards[0];
    expect(running?.rows?.[0]).toMatchObject({ ref: 'PAW-1', state: 'running', address: copies[0] });
    const failed = whereItRuns({ ...base, runs: [run({ state: 'failed', lastError: 'port taken\nmore' })] })
      .cards[0];
    expect(failed?.chip).toEqual({ label: 'Failed', tone: 'red' });
    expect(failed?.rows?.[0]?.reason).toBe('port taken');
  });

  it('eight failed tries of one branch give one row, the newest', () => {
    const c = whereItRuns({ ...base, runs: tries(8) }).cards[0];
    expect(c?.rows).toHaveLength(1);
    expect(c?.rows?.[0]).toMatchObject({ key: 'try-8', state: 'failed', reason: 'failed try 8' });
    expect(c?.chip.label).toBe('Failed');
  });

  it('a Try again that is starting takes the place of the failed tries', () => {
    const again = run({ id: 'again', state: 'starting', createdAt: '2027-01-01T11:00:00.000Z' });
    const rows = whereItRuns({ ...base, runs: [...tries(3), again] }).cards[0]?.rows;
    expect(rows?.map((r) => [r.key, r.state])).toEqual([['again', 'starting']]);
  });

  it('failed runs of another branch, computer or card keep their own rows', () => {
    const runs = [
      ...tries(2),
      run({
        id: 'other-branch',
        state: 'failed',
        sources: [{ repoId: 'repo1', repoName: 'shop', branch: 'dev', commit: null }],
      }),
      run({ id: 'other-computer', state: 'failed', workstationId: 'w2' }),
      run({ id: 'other-card', state: 'failed', cardId: 'c2', cardRef: 'PAW-2' }),
    ];
    const rows = whereItRuns({ ...base, runs }).cards[0]?.rows;
    expect(rows?.map((r) => r.key).sort()).toEqual(['other-branch', 'other-card', 'other-computer', 'try-2']);
  });

  it('a test site and a live site', () => {
    const { cards, everLive } = whereItRuns({
      ...base,
      sites: [
        {
          role: 'test',
          host: 'uat.shop.dev',
          url: 'https://uat.shop.dev',
          health: 'healthy',
          version: null,
          failure: null,
        },
        {
          role: 'live',
          host: 'shop.dev',
          url: 'https://shop.dev',
          health: 'healthy',
          version: '1.4.2',
          failure: null,
        },
      ],
    });
    expect(everLive).toBe(true);
    expect(cards[1]?.chip.label).toBe('Healthy');
    expect(cards[1]?.link?.label).toBe('uat.shop.dev');
    expect(cards[2]?.chip.label).toBe('1.4.2');
    expect(cards[2]?.text).toBe('shop.dev · version 1.4.2');
  });

  it('a failed test site shows why', () => {
    const c = whereItRuns({
      ...base,
      sites: [
        { role: 'test', host: null, url: null, health: 'unhealthy', version: null, failure: 'Deploy failed' },
      ],
    }).cards[1];
    expect(c?.chip.label).toBe('Failed');
    expect(c?.text).toBe('Deploy failed');
  });
});

describe('stack model', () => {
  const env = (over: Partial<StackEnv>): StackEnv => ({
    workstationId: 'w1',
    workstationName: 'Sam’s PC',
    state: 'ready',
    summary: null,
    report: { stacks: [], tools: [], summary: 'Ready' },
    ...over,
  });

  it('built with: found, checking, failed, unknown and no code', () => {
    expect(
      builtWithOf({
        usesRepos: true,
        envs: [
          env({ report: { stacks: [{ id: 'node', name: 'Node', repo: 'web' }], tools: [], summary: '' } }),
        ],
      }),
    ).toEqual({ state: 'found', title: 'Node', chips: ['web'] });
    expect(builtWithOf({ usesRepos: true, envs: [env({ state: 'preparing', report: null })] }).state).toBe(
      'checking',
    );
    expect(
      builtWithOf({ usesRepos: true, envs: [env({ state: 'failed', summary: 'No git', report: null })] }),
    ).toEqual({
      state: 'failed',
      text: 'No git',
    });
    expect(builtWithOf({ usesRepos: true, envs: [] }).state).toBe('unknown');
    expect(builtWithOf({ usesRepos: false, envs: [] }).state).toBe('no-code');
  });

  it('tools per computer with chips', () => {
    const cards = toolCardsOf([
      env({
        report: {
          stacks: [],
          summary: '',
          tools: [
            { tool: 'node', status: 'ok', version: '22' },
            { tool: 'pnpm', status: 'missing' },
            { tool: 'dotnet', status: 'failed', detail: 'no access' },
            { tool: 'x', status: 'skipped' },
          ],
        },
      }),
    ]);
    expect(cards[0]?.title).toBe('Tools on Sam’s PC');
    expect(cards[0]?.rows.map((r) => r.chip.label)).toEqual(['Installed', 'Missing', 'Failed']);
    expect(cards[0]?.rows[2]?.detail).toBe('no access');
    expect(cards[0]?.rows.map((r) => r.decide)).toEqual([null, null, null]);
  });

  it('a missing tool asked about on the Desk is waiting for you, with Decide on that item', () => {
    const DESK = '0192f3a0-0000-7000-8000-0000000000d1';
    const cards = toolCardsOf(
      [
        env({
          report: {
            stacks: [],
            summary: '',
            tools: [
              { tool: 'nodejs', status: 'needs_access' },
              { tool: 'pnpm', status: 'missing' },
              { tool: 'git', status: 'ok' },
            ],
          },
        }),
      ],
      [
        { deskItemId: DESK, label: 'Node.js' },
        { deskItemId: 'other', label: 'Git' },
      ],
    );
    const rows = cards[0]?.rows ?? [];
    expect(rows[0]?.chip).toEqual({ label: 'Waiting for you', tone: 'amber' });
    expect(rows[0]?.decide).toBe(`/desk/${DESK}`);
    expect(rows[1]?.chip.label).toBe('Missing');
    expect(rows[1]?.decide).toBeNull();
    // An installed tool is installed even when an old request waits.
    expect(rows[2]?.chip.label).toBe('Installed');
    expect(rows[2]?.decide).toBeNull();
  });

  it('code rows: repository, access, commits as and main branch', () => {
    const rows = codeRowsOf({
      repos: [
        {
          id: 'r1',
          name: 'web',
          remoteUrl: 'https://github.com/paw/web.git',
          remoteUrlNormalized: 'github.com/paw/web',
          accessMethod: null,
          workingBranch: 'develop',
        },
        {
          id: 'r2',
          name: 'api',
          remoteUrl: 'git@gitlab.com:paw/api.git',
          remoteUrlNormalized: 'gitlab.com/paw/api',
          accessMethod: 'ssh',
          workingBranch: null,
        },
        { id: 'r3', name: 'notes', local: { workstationName: 'Lab' }, workingBranch: null },
      ],
      projectBranch: 'main',
      commitAs: 'Sam Okafor',
      clones: [{ repoId: 'r2', workstationName: 'Build box' }],
      envs: [{ workstationName: 'Sam’s PC' }],
    });
    expect(rows).toEqual([
      {
        id: 'r1',
        repository: 'github.com/paw/web',
        access: 'GitHub sign-in on Sam’s PC. No keys.',
        commitsAs: 'Sam Okafor',
        mainBranch: 'develop',
      },
      {
        id: 'r2',
        repository: 'gitlab.com/paw/api',
        access: 'SSH key on Build box.',
        commitsAs: 'Sam Okafor',
        mainBranch: 'main',
      },
      { id: 'r3', repository: 'notes', access: null, commitsAs: 'Sam Okafor', mainBranch: 'main' },
    ]);
  });

  it('code rows: no commit name and no computer', () => {
    const [row] = codeRowsOf({
      repos: [{ id: 'r1', name: 'web', remoteUrl: 'https://github.com/paw/web.git', workingBranch: null }],
      projectBranch: null,
      commitAs: null,
      clones: [],
      envs: [],
    });
    expect(row?.access).toBe('GitHub sign-in. No keys.');
    expect(row?.commitsAs).toBe('Not set');
    expect(row?.mainBranch).toBe('Not set');
  });
});
