import { describe, expect, it } from 'vitest';
import {
  type BrowserToServer,
  BrowserToServerSchema,
  IpcReportRequestSchema,
  IpcReportResponseSchema,
  IpcRpcRequestSchema,
  IpcRpcResponseSchema,
  isAckedFromRunner,
  isAckedFromServer,
  isTerminalReport,
  makeEnvelope,
  outcomeDataSchema,
  RunnerToServerSchema,
  type ServerToBrowser,
  ServerToBrowserSchema,
  ServerToRunnerSchema,
  ShiftReportSchema,
  uuidv7,
} from '../src/index.ts';
import { agentSpec, buildBrief, env, TS, U } from './fixtures.ts';

const roundTrip = (schema: { parse(v: unknown): unknown }, sample: unknown) => {
  const parsed = schema.parse(sample);
  expect(parsed).toEqual(sample);
  // Survives the wire.
  expect(schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(sample);
};

const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 };
const repos = [{ remoteUrl: 'git@github.com:acme/web.git', localPath: '/src/web', headBranch: 'main' }];
const outcomeReport = { kind: 'outcome' as const, outcomeId: 'handoff', note: 'done', data: {} };

const runnerToServer: Record<string, Record<string, unknown>> = {
  hello: {
    ...env('hello'),
    runnerVersion: '0.1.0',
    protocol: 1,
    platform: 'linux',
    hostname: 'desk',
    runtimes: [{ id: 'claude-code', version: '2.1.0', available: true, capabilities: ['shell', 'edit'] }],
    repos,
    vaults: [{ vaultId: 'v1', localPath: '/vaults/v1', clean: true }],
    activeShifts: [{ shiftId: U.a, cardId: U.c, agentId: U.b, startedAt: TS }],
    outboxPending: 2,
  },
  'outbox.flushed': { ...env('outbox.flushed') },
  heartbeat: { ...env('heartbeat'), activeShifts: [U.a], load: { runningShifts: 1 } },
  'repos.report': { ...env('repos.report'), repos },
  'runner.update': {
    ...env('runner.update'),
    state: 'pending',
    latestVersion: '0.1.1',
    lastCheckedAt: TS,
    detail: '0.1.1 is downloaded and installs as soon as this runner is idle',
  },
  'git.report': {
    ...env('git.report'),
    connections: [
      {
        provider: 'github',
        host: 'github.com',
        state: 'connected',
        account: 'octo',
        method: 'cli',
        checkedAt: '2026-10-10T08:00:00.000Z',
      },
    ],
  },
  'involvement.choice': {
    ...env('involvement.choice'),
    choiceId: U.a,
    orgId: U.b,
    level: 'check_ins',
  },
  'jira.report': {
    ...env('jira.report'),
    status: { state: 'connected', baseUrl: 'https://acme.atlassian.net', account: 'Pieter' },
  },
  'integrations.report': {
    ...env('integrations.report'),
    registryVersion: 1,
    integrations: [
      {
        kind: 'jira',
        instance: '',
        state: 'connected',
        account: 'Pieter',
        checkedAt: '2026-10-14T10:00:00.000Z',
        scope: 'workstation',
      },
    ],
  },
  'integration.session': {
    ...env('integration.session'),
    sessionId: 'sess-1',
    kind: 'github',
    instance: 'github.com',
    state: 'awaiting_user',
    prompt: { url: 'https://github.com/login/device', urlHost: 'github.com', userCode: 'ABCD-1234' },
  },
  'preflight.report': {
    ...env('preflight.report'),
    version: 1,
    checkedAt: '2026-12-16T10:00:00.000Z',
    checks: [{ id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' }],
  },
  'tool.request': {
    ...env('tool.request'),
    requestId: U.a,
    projectId: U.b,
    orgId: U.c,
    toolId: 'ffmpeg',
    label: 'FFmpeg',
    version: '7.1',
    sizeBytes: 80_000_000,
    onList: true,
    needsPasskey: false,
  },
  'tool.answered': {
    ...env('tool.answered'),
    requestId: U.a,
    decision: 'approved',
    how: 'local',
  },
  'tools.report': {
    ...env('tools.report'),
    tools: [
      {
        toolId: 'ffmpeg',
        label: 'FFmpeg',
        version: '7.1',
        source: 'trusted',
        projectIds: [U.b],
        state: 'installed',
      },
    ],
  },
  'toolchains.report': {
    ...env('toolchains.report'),
    toolchains: [
      {
        name: 'dotnet',
        source: 'detected',
        version: '8.0.425, 10.0.401 (~/.dotnet)',
        binDirs: ['/home/me/.dotnet'],
        readDirs: ['/home/me/.dotnet'],
        envKeys: ['DOTNET_ROOT'],
      },
    ],
  },
  'mcp.servers': {
    ...env('mcp.servers'),
    servers: [
      {
        name: 'plugin_atlassian_atlassian',
        plugin: 'atlassian',
        server: 'atlassian',
        transport: 'http',
        host: 'mcp.atlassian.com',
      },
    ],
  },
  'org.folders': {
    ...env('org.folders'),
    folders: [
      {
        orgId: '0192f3a0-0000-7000-8000-000000000900',
        folder: '/home/me/src/acme',
        valid: true,
        reason: null,
        repoCount: 3,
      },
    ],
    candidates: ['/home/me/src/acme'],
  },
  'runtimes.report': {
    ...env('runtimes.report'),
    runtimes: [
      {
        id: 'claude-code',
        version: '2.1.288',
        available: false,
        capabilities: [],
        sandbox: 'unavailable',
        sandboxReason: 'Native Windows: install the runner in WSL2',
      },
    ],
  },
  'shift.accepted': { ...env('shift.accepted'), shiftId: U.a },
  'shift.rejected': {
    ...env('shift.rejected'),
    shiftId: U.a,
    reason: 'rebase_conflict',
    detail: 'conflict',
    conflictedFiles: ['a.ts'],
  },
  'shift.session': {
    ...env('shift.session'),
    shiftId: U.a,
    runtimeSessionId: 'sess-1',
    contextTokens: 42_000,
    resume: { state: 'fresh_too_large', detail: '130K context tokens (limit 120K)' },
  },
  'runner.error': {
    ...env('runner.error'),
    signature: 'unhandledRejection:TypeError:cannot read x',
    message: 'cannot read x',
    stack: 'TypeError: cannot read x\n    at f (runner.mjs:1:1)',
    version: '0.1.24',
    context: 'shift.start',
  },
  'devops.audit': {
    ...env('devops.audit'),
    entries: [
      {
        at: TS,
        sessionRef: U.a,
        kind: 'shift',
        decision: 'refused',
        rule: 'off_workstation',
        command: 'ssh uat ls',
      },
    ],
  },
  'role.smoke': {
    ...env('role.smoke'),
    runnerVersion: '0.1.24',
    results: [
      { roleKey: 'reviewer', ok: true },
      { roleKey: 'builder', ok: false, detail: 'aom handoff could not reach the runner' },
    ],
  },
  'shift.started': {
    ...env('shift.started'),
    shiftId: U.a,
    runtimeSessionId: 's1',
    worktree: {
      path: '/wt/WEB-12',
      branchName: 'aom/web-12-x',
      baseBranch: 'main',
      created: true,
      headSha: 'abc123',
    },
  },
  'shift.progress': {
    ...env('shift.progress'),
    shiftId: U.a,
    items: [{ at: TS, kind: 'tool', text: 'Edit foo.ts' }],
  },
  'shift.report': {
    ...env('shift.report'),
    shiftId: U.a,
    reportId: U.d,
    report: outcomeReport,
    diffStats: { files: 2, added: 10, removed: 1, architecturalPaths: [] },
    riskTier: 'small',
  },
  'run.status': { ...env('run.status'), envId: U.a, state: 'healthy', services: [] },
  'run.log': { ...env('run.log'), envId: U.a, service: 'web', lines: ['ready'] },
  'run.plan.saved': {
    ...env('run.plan.saved'),
    envId: U.a,
    plan: { version: 1, repos: [], setup: [], services: [], notes: '' },
  },
  'run.replay.failed': {
    ...env('run.replay.failed'),
    envId: U.a,
    reason: 'step failed',
    logTail: 'boom',
    stale: false,
  },
  'repo.sync_status': {
    ...env('repo.sync_status'),
    status: {
      repoId: U.a,
      workingBranch: 'dev',
      state: 'behind',
      ahead: 0,
      behind: 2,
      dirty: false,
      onBranch: true,
      checkedOutBranch: 'dev',
      checkedAt: '2026-10-14T10:00:00.000Z',
    },
  },
  'shift.ended': {
    ...env('shift.ended'),
    shiftId: U.a,
    outcome: 'reported',
    exitCode: 0,
    durationMs: 1234,
    usage,
    finalText: 'bye',
    guardViolations: [{ rule: 'reviewer_modified_code', detail: 'x' }],
  },
  'worktrees.query': {
    ...env('worktrees.query'),
    queryId: 'q1',
    paths: ['/home/u/.aom-runner/worktrees/TOY-1a2b3c4d/TOY-1'],
  },
  'rpc.request': {
    ...env('rpc.request'),
    rpcId: 'r1',
    shiftId: U.a,
    method: 'ledger.search',
    params: { query: 'cookies' },
  },
  'chat.delta': { ...env('chat.delta'), chatId: 'c1', threadId: U.c, text: 'hi' },
  'chat.activity': {
    ...env('chat.activity'),
    chatId: 'c1',
    threadId: U.c,
    seq: 0,
    segment: { type: 'thinking' },
  },
  'chat.profile': { ...env('chat.profile'), chatId: 'c1', threadId: U.c, profile: 'restricted' },
  'chat.done': { ...env('chat.done'), chatId: 'c1', threadId: U.c, messageText: 'hi there', usage },
  'run.usage': { ...env('run.usage'), kind: 'chat', id: 'c1', usage },
  'chat.error': { ...env('chat.error'), chatId: 'c1', threadId: U.c, error: 'boom' },
  'packs.report': { ...env('packs.report'), packId: U.a, state: 'current', sha: 'a'.repeat(40) },
  'capabilities.project.report': {
    ...env('capabilities.project.report'),
    projectId: U.a,
    items: [],
    issues: [],
  },
  'capabilities.report': { ...env('capabilities.report'), vaultId: U.a, items: [], issues: [] },
  'command.result': { ...env('command.result'), commandId: 'k1', ok: true, result: { removed: true } },
  'vault.status': { ...env('vault.status'), vaultId: 'v1', lastPullAt: TS, lastPushAt: null, error: 'x' },
  'vault.conflict': { ...env('vault.conflict'), vaultId: 'v1', files: ['standing-orders.md'] },
  'devops.install.local': { ...env('devops.install.local'), on: true },
  'workstation.override.local': {
    ...env('workstation.override.local'),
    override: { backend: 'gateway', model: 'qwen3-coder' },
    requestId: 'req-1',
  },
  'devops.state': { ...env('devops.state'), grants: [], boxes: [] },
  'disk.status': {
    ...env('disk.status'),
    level: 'warning',
    hold: false,
    path: '/data',
    freeBytes: 10 * 1024 ** 3,
    totalBytes: 100 * 1024 ** 3,
    measuredAt: '2026-12-23T10:00:00.000Z',
    warnBytes: 15 * 1024 ** 3,
    stopBytes: 5 * 1024 ** 3,
    warnClearBytes: 17 * 1024 ** 3,
    resumeBytes: 6 * 1024 ** 3,
    limitSource: 'default',
    breakdown: {
      state: 'partial',
      items: [{ category: 'card_folders', bytes: 1024 }],
      note: 'Docker is not installed',
    },
  },
  'safety.state': {
    ...env('safety.state'),
    preset: 'balanced',
    choiceOpen: false,
    canChange: 'passkey',
    settings: [{ id: 'profile', value: 'Balanced' }],
    switches: {
      devopsRequests: 'ask',
      deploy: 'ask',
      devopsInstall: true,
      toolInstall: true,
      hygiene: 'run',
      ceilingDocker: true,
      containerEgress: false,
    },
  },
  'approvals.held': {
    ...env('approvals.held'),
    items: [
      {
        id: 'h1',
        kind: 'recipe.write',
        summary: 'write delivery/deploy.sh',
        commandHash: 'a'.repeat(64),
        createdAt: '2026-11-20T23:00:00.000Z',
        expiresAt: '2026-11-21T23:00:00.000Z',
      },
    ],
  },
  'copy.dial.failed': { ...env('copy.dial.failed'), dialId: U.a, reason: 'not_live' },
  'release.artefact.prepared': {
    ...env('release.artefact.prepared'),
    releaseId: U.a,
    targetId: U.b,
    artefactSha256: 'b'.repeat(64),
    version: '1.10.0',
  },
  'deploy.progress': { ...env('deploy.progress'), runId: U.d, phase: 'started' },
  'ci.progress': { ...env('ci.progress'), runId: U.d, phase: 'started' },
  'postmerge.progress': { ...env('postmerge.progress'), runId: U.d, phase: 'started' },
  'testrun.progress': { ...env('testrun.progress'), runId: U.d, state: 'queued', position: 0 },
  'mergecheck.progress': {
    ...env('mergecheck.progress'),
    jobId: U.d,
    phase: 'started',
    baseSha: 'b'.repeat(40),
    jobLimitMin: 120,
  },
  'suite.progress': { ...env('suite.progress'), jobId: U.d, phase: 'started' },
  'token.rotate': { ...env('token.rotate') },
  'storage.report': {
    ...env('storage.report'),
    connections: [{ connectionId: U.d, state: 'connected', checkedAt: TS }],
  },
  'storage.auth': { ...env('storage.auth'), sessionId: 's1', connectionId: U.d, state: 'done' },
  'storage.grant.result': {
    ...env('storage.grant.result'),
    grantId: U.d,
    ok: true,
    grant: {
      provider: 's3',
      method: 'PUT',
      url: 'https://b.s3.example.com/k?X-Amz-Signature=abc',
      headers: { 'if-none-match': '*' },
      chunkBytes: null,
      expiresAt: 1760000000000,
    },
  },
  'storage.grant.offset': { ...env('storage.grant.offset'), grantId: U.d, offset: 10 },
  'storage.grant.verified': {
    ...env('storage.grant.verified'),
    grantId: U.d,
    ok: false,
    error: { code: 'type_refused', message: 'no', retryable: false },
  },
  'storage.direct.report': {
    ...env('storage.direct.report'),
    connections: [{ connectionId: U.d, uploadOrigin: 'https://s3.example.com', reason: null }],
  },
  'storage.write.credit': { ...env('storage.write.credit'), transferId: U.d, upTo: 8 },
  'storage.write.result': {
    ...env('storage.write.result'),
    transferId: U.d,
    ok: false,
    error: { code: 'unavailable', message: 'down', retryable: true },
  },
  'storage.read.meta': {
    ...env('storage.read.meta'),
    transferId: U.d,
    size: 3,
    sha256: 'a'.repeat(64),
    scan: 'clean',
  },
  'storage.read.chunk': { ...env('storage.read.chunk'), transferId: U.d, seq: 0, data: 'AAEC' },
  'storage.read.end': {
    ...env('storage.read.end'),
    transferId: U.d,
    chunks: 1,
    size: 3,
    sha256: 'a'.repeat(64),
  },
  'storage.read.result': {
    ...env('storage.read.result'),
    transferId: U.d,
    ok: false,
    error: { code: 'changed', message: 'changed', retryable: false },
  },
  'storage.delete.result': {
    ...env('storage.delete.result'),
    requestId: U.d,
    ok: true,
    result: 'not_found',
  },
  'relay.serve': {
    ...env('relay.serve'),
    integrations: [{ integrationId: '11111111-1111-4111-8111-111111111111', kind: 'generic' }],
  },
  'relay.response': {
    ...env('relay.response'),
    requestId: '11111111-1111-4111-8111-111111111111',
    status: 200,
    body: 'MTIz',
  },
  'relay.forge_hint': {
    ...env('relay.forge_hint'),
    integrationId: '11111111-1111-4111-8111-111111111111',
    provider: 'github',
    event: 'push',
    repo: 'acme/web',
    branch: 'main',
    deliveryId: 'd-1',
  },
  'repo.commit.probe.result': {
    ...env('repo.commit.probe.result'),
    requestId: '11111111-1111-4111-8111-111111111111',
    ok: true,
    sha: 'a'.repeat(40),
    shortSha: 'aaaaaaa',
    subject: 'chore(release): 1.9.0',
    author: 'Dev',
    committedAt: '2026-11-14T10:00:00.000Z',
  },
  'repo.ci.read.result': {
    ...env('repo.ci.read.result'),
    requestId: '11111111-1111-4111-8111-111111111111',
    ok: true,
    sha: 'a'.repeat(40),
    files: [{ path: '.github/workflows/ci.yml', text: 'on: push\n' }],
    skipped: [{ path: '.github/workflows/link.yml', reason: 'symlink' }],
  },
  'ci.log.fetch.result': {
    ...env('ci.log.fetch.result'),
    requestId: '11111111-1111-4111-8111-111111111111',
    ok: true,
    text: '## step 1 "Test"\nok\n',
    totalBytes: 20,
    truncated: false,
  },
  ack: { ...env('ack'), ackOf: U.d },
};

const serverToRunner: Record<string, Record<string, unknown>> = {
  welcome: {
    ...env('welcome'),
    workstationId: U.a,
    serverTime: TS,
    heartbeatSec: 15,
    limits: { maxConcurrentShifts: 4 },
  },
  'shift.start': {
    ...env('shift.start'),
    shiftId: U.a,
    claimId: U.d,
    kind: 'card',
    agent: agentSpec,
    brief: buildBrief(),
    worktree: {
      mode: 'create',
      repoId: U.c,
      remoteUrlNormalized: 'github.com/acme/web',
      baseBranch: 'main',
      branchName: 'aom/web-12-add-login-page',
    },
    prepare: { rebase: false },
    maxShiftMinutes: 60,
  },
  'run.follow': { ...env('run.follow'), envId: U.a, follow: true },
  'copy.dial': { ...env('copy.dial'), dialId: U.a, envId: U.b, port: 3000 },
  'involvement.choice.result': {
    ...env('involvement.choice.result'),
    choiceId: U.a,
    applied: true,
    level: 'check_ins',
  },
  'shift.stop': { ...env('shift.stop'), shiftId: U.a, reason: 'timeout' },
  'shift.kill_tools': { ...env('shift.kill_tools'), shiftId: U.a },
  'shift.report.result': { ...env('shift.report.result'), reportId: U.d, accepted: false, error: 'nope' },
  'worktrees.live': {
    ...env('worktrees.live'),
    queryId: 'q1',
    live: ['/home/u/.aom-runner/worktrees/TOY-1a2b3c4d/TOY-1'],
  },
  'rpc.response': { ...env('rpc.response'), rpcId: 'r1', ok: true, result: { hits: [] } },
  'chat.start': {
    ...env('chat.start'),
    chatId: 'c1',
    threadId: U.c,
    agent: agentSpec,
    message: 'hello',
    resumeSessionId: 's1',
    context: { projectId: U.d, cardRef: 'WEB-12' },
  },
  'chat.cancel': { ...env('chat.cancel'), chatId: 'c1' },
  'token.rotated': { ...env('token.rotated'), token: 'aomr_newtoken' },
  'storage.write.open': {
    ...env('storage.write.open'),
    transferId: U.d,
    connectionId: U.d,
    folder: '{client}',
    name: 'doc',
    vars: { client: 'Smith' },
    contentType: 'text/plain',
    size: 3,
    deadlineMs: 60000,
  },
  'storage.grant.open': {
    ...env('storage.grant.open'),
    grantId: U.d,
    connectionId: U.d,
    folder: 'f',
    name: 'n',
    vars: {},
    ext: 'pdf',
    contentType: 'application/pdf',
    size: 10,
    sha256: 'a'.repeat(64),
    accepted: ['pdf'],
    pageOrigin: 'https://app.example',
    ttlMs: 300000,
    submission: { orgId: U.d, formId: U.d, submissionId: U.d },
    scan: { field: 'f', fileName: 'x.pdf' },
  },
  'storage.grant.status': { ...env('storage.grant.status'), grantId: U.d },
  'storage.grant.finish': {
    ...env('storage.grant.finish'),
    grantId: U.d,
    size: 10,
    sha256: 'a'.repeat(64),
  },
  'storage.grant.cancel': { ...env('storage.grant.cancel'), grantId: U.d, reason: 'retry' },
  'storage.write.chunk': { ...env('storage.write.chunk'), transferId: U.d, seq: 0, data: 'YWJj' },
  'storage.write.end': {
    ...env('storage.write.end'),
    transferId: U.d,
    chunks: 1,
    size: 3,
    sha256: 'a'.repeat(64),
  },
  'storage.write.abort': { ...env('storage.write.abort'), transferId: U.d, reason: 'timeout' },
  'storage.read.open': {
    ...env('storage.read.open'),
    transferId: U.d,
    connectionId: U.d,
    path: 'Forms/a.pdf',
    size: 3,
    sha256: 'a'.repeat(64),
    maxBytes: 1024,
    purpose: 'view',
    deadlineMs: 300000,
  },
  'storage.read.credit': { ...env('storage.read.credit'), transferId: U.d, upTo: 8 },
  'storage.read.abort': { ...env('storage.read.abort'), transferId: U.d, reason: 'client_gone' },
  'storage.delete': {
    ...env('storage.delete'),
    requestId: U.d,
    connectionId: U.d,
    path: 'Forms/a.pdf',
    providerId: 'id1',
  },
  'relay.serve.result': {
    ...env('relay.serve.result'),
    accepted: ['11111111-1111-4111-8111-111111111111'],
    refused: [],
  },
  'relay.request': {
    ...env('relay.request'),
    requestId: '11111111-1111-4111-8111-111111111111',
    integrationId: '11111111-1111-4111-8111-111111111111',
    kind: 'generic',
    method: 'POST',
    query: 'a=1',
    headers: [['content-type', 'text/plain']],
    body: 'MTIz',
    deadlineMs: 4750,
  },
  'repo.commit.probe': {
    ...env('repo.commit.probe'),
    requestId: '11111111-1111-4111-8111-111111111111',
    remoteUrlNormalized: 'github.com/acme/toy',
    branch: 'main',
    sha: 'abc1234',
    deadlineMs: 24000,
  },
  'repo.ci.read': {
    ...env('repo.ci.read'),
    requestId: '11111111-1111-4111-8111-111111111111',
    remoteUrlNormalized: 'github.com/acme/toy',
    branch: 'main',
    dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }],
    files: [],
    deadlineMs: 29000,
  },
  'ci.log.fetch': {
    ...env('ci.log.fetch'),
    requestId: '11111111-1111-4111-8111-111111111111',
    runId: '22222222-2222-4222-8222-222222222222',
    job: 0,
    deadlineMs: 14000,
  },
  command: {
    ...env('command'),
    commandId: 'k1',
    command: 'worktree.remove',
    payload: { path: '/wt/WEB-12', deleteBranch: false },
  },
  ack: { ...env('ack'), ackOf: U.d },
};

const unionTypes = (s: { options: ReadonlyArray<{ shape: { type: { value: string } } }> }) =>
  s.options.map((o) => o.shape.type.value).sort();

describe('runner protocol', () => {
  it('has a round-trip sample for every runner -> server message', () => {
    expect(Object.keys(runnerToServer).sort()).toEqual(unionTypes(RunnerToServerSchema));
  });
  it.each(Object.entries(runnerToServer))('runner -> server %s round-trips', (_t, sample) => {
    roundTrip(RunnerToServerSchema, sample);
  });

  it('has a round-trip sample for every server -> runner message', () => {
    expect(Object.keys(serverToRunner).sort()).toEqual(unionTypes(ServerToRunnerSchema));
  });
  it.each(Object.entries(serverToRunner))('server -> runner %s round-trips', (_t, sample) => {
    roundTrip(ServerToRunnerSchema, sample);
  });

  it('rejects bad envelopes', () => {
    expect(ServerToRunnerSchema.safeParse({ ...serverToRunner.ack, v: 2 }).success).toBe(false);
    expect(ServerToRunnerSchema.safeParse({ ...serverToRunner.ack, type: 'nope' }).success).toBe(false);
    expect(RunnerToServerSchema.safeParse({ ...runnerToServer.heartbeat, ts: 'yesterday' }).success).toBe(
      false,
    );
    expect(
      RunnerToServerSchema.safeParse({ ...runnerToServer['shift.rejected'], reason: 'sulking' }).success,
    ).toBe(false);
  });

  it('makeEnvelope produces valid envelopes', () => {
    const m = makeEnvelope('shift.accepted', { shiftId: U.a });
    expect(RunnerToServerSchema.parse(m)).toEqual(m);
    expect(m.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('knows which messages are acked', () => {
    for (const t of ['shift.accepted', 'shift.report', 'shift.ended', 'command.result', 'chat.done']) {
      expect(isAckedFromRunner(t)).toBe(true);
    }
    for (const t of ['heartbeat', 'shift.progress', 'hello', 'ack']) expect(isAckedFromRunner(t)).toBe(false);
    expect(isAckedFromServer('shift.stop')).toBe(true);
    expect(isAckedFromServer('shift.start')).toBe(false);
  });

  it('uuidv7 ids are version 7', () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/);
  });
});

describe('browser protocol', () => {
  const toServer: Record<string, BrowserToServer> = {
    hello: { type: 'hello', lastSeq: 42 },
    'chat.send': { type: 'chat.send', threadId: U.c, body: 'hi', clientMsgId: 'm1' },
    'chat.cancel': { type: 'chat.cancel', threadId: U.c },
    'shift.watch': { type: 'shift.watch', shiftId: U.a },
    'shift.unwatch': { type: 'shift.unwatch', shiftId: U.a },
    'run.watch': { type: 'run.watch', envId: U.a },
    'run.unwatch': { type: 'run.unwatch', envId: U.a },
    ping: { type: 'ping' },
  };
  const toBrowser: Record<string, ServerToBrowser> = {
    ready: { type: 'ready', seq: 10 },
    event: {
      type: 'event',
      event: {
        seq: 11,
        type: 'CardCreated',
        streamId: `card-${U.c}`,
        payload: { cardId: U.c },
        actor: { kind: 'user', id: U.a },
        projectId: U.d,
        createdAt: TS,
      },
    },
    resync: { type: 'resync' },
    'shift.progress': {
      type: 'shift.progress',
      shiftId: U.a,
      cardId: U.c,
      items: [{ at: TS, kind: 'text', text: 'working' }],
    },
    'chat.delta': { type: 'chat.delta', threadId: U.c, text: 'hi' },
    'chat.activity': { type: 'chat.activity', threadId: U.c, seq: 0, segment: { type: 'thinking' } },
    'chat.done': { type: 'chat.done', threadId: U.c, messageId: U.d },
    'chat.queued': { type: 'chat.queued', threadId: U.c, clientMsgId: 'm1', workstationName: 'Desk' },
    'chat.error': { type: 'chat.error', threadId: U.c, reason: 'workstation_offline' },
    'chat.retrying': { type: 'chat.retrying', threadId: U.c },
    'run.changed': { type: 'run.changed', envId: U.a },
    'preflight.changed': { type: 'preflight.changed', workstationId: U.a },
    'run.log': { type: 'run.log', envId: U.a, service: 'web', lines: ['x'] },
    'session.turn': {
      type: 'session.turn',
      threadId: U.c,
      turnId: U.a,
      participantId: null,
      status: 'running',
    },
    'discovery.updated': { type: 'discovery.updated', threadId: U.c },
    presence: { type: 'presence', workstationId: U.a, connected: true },
    pong: { type: 'pong' },
  };
  it('has a sample for every message', () => {
    expect(Object.keys(toServer).sort()).toEqual(
      BrowserToServerSchema.options.map((o) => o.shape.type.value).sort(),
    );
    expect(Object.keys(toBrowser).sort()).toEqual(
      ServerToBrowserSchema.options.map((o) => o.shape.type.value).sort(),
    );
  });
  it.each(Object.entries(toServer))('client -> server %s round-trips', (_t, s) =>
    roundTrip(BrowserToServerSchema, s),
  );
  it.each(Object.entries(toBrowser))('server -> client %s round-trips', (_t, s) =>
    roundTrip(ServerToBrowserSchema, s),
  );
});

describe('ipc', () => {
  const reports = {
    outcome: outcomeReport,
    question: {
      kind: 'question',
      text: 'Which db?',
      options: ['pg', 'sqlite'],
      recommend: 0,
      doing: 'picking a db',
      force: false,
      blocking: true,
      wait: false,
      converts: false,
    },
    comment: { kind: 'comment', note: 'fyi' },
  } as const;
  it.each(Object.entries(reports))('report %s round-trips', (_k, r) => {
    roundTrip(ShiftReportSchema, r);
    roundTrip(IpcReportRequestSchema, { report: r });
  });
  it('applies question defaults', () => {
    expect(ShiftReportSchema.parse({ kind: 'question', text: 'q' })).toEqual({
      force: false,
      kind: 'question',
      text: 'q',
      options: [],
      doing: '',
      blocking: true,
      wait: false,
      converts: false,
    });
  });
  it('terminal reports', () => {
    expect(isTerminalReport(reports.outcome)).toBe(true);
    expect(isTerminalReport(ShiftReportSchema.parse(reports.question))).toBe(true);
    expect(isTerminalReport(ShiftReportSchema.parse({ ...reports.question, blocking: false }))).toBe(false);
    expect(isTerminalReport(reports.comment)).toBe(false);
  });
  it('responses and rpc round-trip', () => {
    roundTrip(IpcReportResponseSchema, {
      accepted: true,
      message: 'Recorded. Finish now; do not make further changes.',
    });
    roundTrip(IpcReportResponseSchema, {
      accepted: false,
      message: 'rejected',
      error: 'guard',
      guardViolations: [{ rule: 'reviewer_modified_code', detail: 'x' }],
    });
    roundTrip(IpcRpcRequestSchema, { method: 'card.get', params: {} });
    roundTrip(IpcRpcResponseSchema, { ok: true, result: { a: 1 } });
    roundTrip(IpcRpcResponseSchema, { ok: false, error: 'nope' });
  });
  it('validates outcome data by kind', () => {
    expect(outcomeDataSchema('review').safeParse({ score: 4, reasons: ['weak_tests'] }).success).toBe(true);
    expect(outcomeDataSchema('review').safeParse({ score: 9 }).success).toBe(false);
    expect(
      outcomeDataSchema('testEvidence').safeParse({
        commands: ['pnpm test'],
        summary: 'ok',
        outputExcerpt: '',
      }).success,
    ).toBe(true);
    expect(outcomeDataSchema('testEvidence').safeParse({}).success).toBe(false);
    expect(outcomeDataSchema('none').safeParse({}).success).toBe(true);
  });
});

describe('brokenRepos on hello and repos.report', () => {
  const broken = {
    remoteUrlNormalized: 'github.com/acme/web',
    localPath: '/src/web',
    error: 'failed to read .git/commondir',
  };
  for (const type of ['hello', 'repos.report'] as const) {
    it(`${type} parses with and without the field`, () => {
      const base = runnerToServer[type] as Record<string, unknown>;
      const without = RunnerToServerSchema.parse(base) as { brokenRepos?: unknown };
      expect(without.brokenRepos).toBeUndefined();
      const withField = RunnerToServerSchema.parse({ ...base, brokenRepos: [broken] }) as {
        brokenRepos?: unknown;
      };
      expect(withField.brokenRepos).toEqual([broken]);
    });

    it(`${type} stays valid when the field is malformed (the field is dropped)`, () => {
      const base = runnerToServer[type] as Record<string, unknown>;
      for (const bad of [[{ ...broken, error: 5 }], 'x', [{ ...broken, error: 'e'.repeat(301) }]]) {
        const parsed = RunnerToServerSchema.safeParse({ ...base, brokenRepos: bad });
        expect(parsed.success).toBe(true);
        expect((parsed.data as { brokenRepos?: unknown }).brokenRepos).toBeUndefined();
      }
    });
  }
});
