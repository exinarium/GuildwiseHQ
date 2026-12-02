import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, E2E_DIR, paths } from '../support/env.ts';
import { addRepoRoot, killRunner, pairRunner, runnerConnected, startRunner } from '../support/runner.ts';

// Sandbox leftovers in a main clone (the production incident: empty read-only mount targets in .git, an empty commondir
// that breaks every git command, *.claude-sandbox-quarantine-* files). The runner sweeps them at start-up, before the
// repository scan, so the clone is reported as a normal repository; non-empty and writable files are never touched.
test.describe.configure({ mode: 'serial' });

const SWEEPER = { email: 'sweeper@e2e.test', name: 'E2E Sweeper', password: 'sweeper-password-12345' };
const HOME = paths.runnerHome('leftovers');
const LOG = `${HOME}.out.log`;
const REPO_ROOT = join(E2E_DIR, 'repos-leftovers');
const CLONE = join(REPO_ROOT, 'toy');
const GIT = join(CLONE, '.git');

/** The incident's empty, read-only placeholders in the common dir. */
const COMMON_STUBS = [
  'commondir',
  'common',
  'config.lock',
  'MERGE_HEAD',
  'MERGE_MODE',
  'ORIG_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'AUTO_MERGE',
  'rebase-apply',
  'rebase-merge',
  'sequencer',
  'shallow',
  'modules',
  'rr-cache',
  'svn',
  'lost-found',
  '.mcp.json',
  'objects/info/alternates',
  '.claude/agents',
  '.claude/commands',
  '.claude/hooks',
  '.claude/launch.json',
  '.claude/loop.md',
  '.claude/output-styles',
  '.claude/routines',
];
const QUARANTINE = ['a1b2c3d4e5f6', '0123456789ab', 'deadbeef0042'].map(
  (h) => `commondir.claude-sandbox-quarantine-${h}`,
);

let api: APIRequestContext;
let workstationId: string;

function stub(p: string): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '');
  chmodSync(p, 0o444);
}

function git(...args: string[]): { status: number | null; out: string } {
  const r = spawnSync('git', ['-C', CLONE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Plants the incident's leftovers: every placeholder empty and read-only, plus quarantine files and a work-tree .mcp.json. */
function plantIncident(): void {
  for (const n of COMMON_STUBS) stub(join(GIT, n));
  for (const n of QUARANTINE) writeFileSync(join(GIT, n), '');
  stub(join(CLONE, '.mcp.json'));
}

const left = (): string[] =>
  [
    ...COMMON_STUBS.map((n) => join(GIT, n)),
    ...QUARANTINE.map((n) => join(GIT, n)),
    join(GIT, '.claude'),
    join(CLONE, '.mcp.json'),
  ].filter((p) => existsSync(p));

async function brokenRows(): Promise<Array<{ local_path: string; error: string }>> {
  return q('SELECT local_path, error FROM workstation_broken_repos WHERE workstation_id=$1', [workstationId]);
}

type Workstation = { id: string; connected?: boolean; repos?: unknown[] };

async function workstations(): Promise<Workstation[]> {
  return (await (await api.get('/api/workstations')).json()).workstations as Workstation[];
}

async function holdsRepo(): Promise<boolean> {
  const ws = await workstations();
  const mine = ws.find((w) => w.id === workstationId);
  return mine?.connected === true && (mine.repos?.length ?? 0) === 1;
}

async function restartRunner(): Promise<void> {
  killRunner('SIGKILL', HOME);
  await waitFor(
    'the killed runner is disconnected',
    () => runnerConnected(api),
    (c) => !c,
    60_000,
  );
  startRunner({}, HOME);
}

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, SWEEPER);
  api = await apiAs(SWEEPER.email, SWEEPER.password);
  rmSync(REPO_ROOT, { recursive: true, force: true });
  mkdirSync(REPO_ROOT, { recursive: true });
  execFileSync('git', ['clone', '-q', paths.origin, CLONE]);
});

test('start-up: a clone full of sandbox leftovers is swept before the scan and reported as a normal repository; non-empty and writable files stay', async () => {
  plantIncident();
  // the files the sweep must never touch: a real merge message, a writable empty file, a real .claude/agents folder in the
  // work tree, and a quarantine file with content
  writeFileSync(join(GIT, 'MERGE_MSG'), "Merge branch 'feature'\n");
  chmodSync(join(GIT, 'MERGE_MSG'), 0o444);
  writeFileSync(join(GIT, 'BISECT_LOG'), '');
  mkdirSync(join(CLONE, '.claude/agents'), { recursive: true });
  writeFileSync(join(CLONE, '.claude/agents/reviewer.md'), '# Reviewer\n');
  const keptQuarantine = join(GIT, 'config.claude-sandbox-quarantine-ffffffffffff');
  writeFileSync(keptQuarantine, '[core]\n');

  // precondition: the clone is broken the way the incident's was
  const before = git('status');
  expect(before.status).not.toBe(0);
  expect(before.out).toContain('commondir');

  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Leftover Box', HOME);
  addRepoRoot(REPO_ROOT, HOME);
  startRunner({}, HOME);
  const ws = await waitFor('runner connected', workstations, (w) => w[0]?.connected === true, 30_000);
  workstationId = (ws[0] as Workstation).id;
  const proj = await api.post('/api/projects', { data: { key: 'SWP', name: 'Sweep project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  const projectId = (await proj.json()).project.id;
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  await waitFor('the workstation holds the toy repo', holdsRepo, (h) => h, 30_000);

  // every placeholder and empty quarantine file is gone; git works again
  expect(left()).toEqual([]);
  const status = git('status', '--porcelain');
  expect(status.status, status.out).toBe(0);
  const common = git('rev-parse', '--git-common-dir');
  expect(common.status, common.out).toBe(0);
  expect(common.out.trim()).toBe('.git');
  expect(await brokenRows()).toEqual([]);

  // the guards: non-empty, writable and non-empty-quarantine files are kept
  expect(readFileSync(join(GIT, 'MERGE_MSG'), 'utf8')).toBe("Merge branch 'feature'\n");
  expect(existsSync(join(GIT, 'BISECT_LOG'))).toBe(true);
  expect(readFileSync(join(CLONE, '.claude/agents/reviewer.md'), 'utf8')).toBe('# Reviewer\n');
  expect(readFileSync(keptQuarantine, 'utf8')).toBe('[core]\n');
  expect(statSync(join(GIT, 'hooks')).isDirectory()).toBe(true);

  // the sweep is logged per repository: what was removed and what was kept, with the reason
  const log = readFileSync(LOG, 'utf8');
  expect(log).toContain(`sandbox leftovers ${CLONE}: removed ${COMMON_STUBS.length + QUARANTINE.length + 2}`);
  expect(log).toContain(`${join(GIT, 'MERGE_MSG')}: not empty`);
  expect(log).toContain(`${join(GIT, 'BISECT_LOG')}: writable: not a sandbox stub`);
  expect(log).toContain(`${keptQuarantine}: quarantined by the sandbox but not empty: inspect`);
});

test('runner killed mid-shift: the leftovers of the killed session are swept at the restart and the repository stays reported', async () => {
  // what a session killed with SIGKILL leaves behind while the runner is up
  for (const n of ['commondir', 'MERGE_HEAD', 'config.lock', '.claude/hooks', '.claude/agents'])
    stub(join(GIT, n));
  writeFileSync(join(GIT, QUARANTINE[0] as string), '');
  stub(join(CLONE, '.mcp.json'));
  expect(git('status').status).not.toBe(0);
  const logBefore = readFileSync(LOG, 'utf8').length;

  await restartRunner();
  await waitFor(
    'the restarted runner logged its sweep',
    async () => readFileSync(LOG, 'utf8').slice(logBefore),
    (l) => l.includes(`sandbox leftovers ${CLONE}: removed 8 `),
    60_000,
  );
  await waitFor('the restarted runner holds the toy repo again', holdsRepo, (h) => h, 60_000);

  expect(left()).toEqual([]);
  expect(git('status', '--porcelain').status).toBe(0);
  expect(git('rev-parse', '--git-common-dir').status).toBe(0);
  expect(await brokenRows()).toEqual([]);
});

test('a writable empty commondir is not a sandbox file: it is kept, and the clone is reported as broken with the git error', async () => {
  writeFileSync(join(GIT, 'commondir'), '');
  expect(git('status').status).not.toBe(0);

  await restartRunner();
  const rows = await waitFor('the clone is reported as broken', brokenRows, (r) => r.length === 1, 60_000);
  expect(rows[0]?.error).toContain('commondir');
  // the sweep kept it and said why
  expect(existsSync(join(GIT, 'commondir'))).toBe(true);
  expect(readFileSync(LOG, 'utf8')).toContain(`${join(GIT, 'commondir')}: writable: not a sandbox stub`);

  // leave the clone usable
  rmSync(join(GIT, 'commondir'));
});

test('real files at placeholder paths survive the start-up sweep: a merge in progress, a real .mcp.json, tracked and symlinked control files', async () => {
  const head = git('rev-parse', 'HEAD');
  expect(head.status, head.out).toBe(0);
  // a merge in progress: git writes MERGE_HEAD with the other side's commit and an empty, writable MERGE_MODE
  writeFileSync(join(GIT, 'MERGE_HEAD'), `${head.out.trim()}\n`);
  chmodSync(join(GIT, 'MERGE_HEAD'), 0o444);
  writeFileSync(join(GIT, 'MERGE_MODE'), '');
  // the repository's own control files in the work tree: a real, read-only .mcp.json and a tracked empty read-only
  // .claude/settings.json (it looks exactly like a stub; only the index says it is real)
  writeFileSync(join(CLONE, '.mcp.json'), '{ "mcpServers": {} }\n');
  chmodSync(join(CLONE, '.mcp.json'), 0o444);
  stub(join(CLONE, '.claude/settings.json'));
  const add = git('add', '-f', '.claude/settings.json');
  expect(add.status, add.out).toBe(0);
  // a symlink at a placeholder path, pointing at an empty read-only file outside the clone
  const target = join(REPO_ROOT, 'empty-target');
  stub(target);
  symlinkSync(target, join(GIT, '.mcp.json'));
  // and real leftovers next to them: the broken commondir and empty quarantine files in .git/.claude and the work tree
  stub(join(GIT, 'commondir'));
  const gitQuarantine = join(GIT, '.claude', 'settings.json.claude-sandbox-quarantine-0a0b0c0d0e0f');
  mkdirSync(dirname(gitQuarantine), { recursive: true });
  writeFileSync(gitQuarantine, '');
  const treeQuarantine = join(CLONE, '.mcp.json.claude-sandbox-quarantine-1a1b1c1d1e1f');
  writeFileSync(treeQuarantine, '');
  expect(git('status').status).not.toBe(0);
  const logBefore = readFileSync(LOG, 'utf8').length;

  await restartRunner();
  const line = await waitFor(
    'the restarted runner logged its sweep',
    async () =>
      readFileSync(LOG, 'utf8')
        .slice(logBefore)
        .split('\n')
        .find((l) => l.includes(`sandbox leftovers ${CLONE}: removed`)) ?? '',
    (l) => l !== '',
    60_000,
  );
  await waitFor('the restarted runner holds the toy repo again', holdsRepo, (h) => h, 60_000);

  // only the leftovers went
  const removed = /removed \d+ \[([^\]]*)\]/.exec(line)?.[1]?.split(', ').sort();
  expect(removed).toEqual(
    [join(GIT, '.claude'), gitQuarantine, join(GIT, 'commondir'), treeQuarantine].sort(),
  );
  expect(existsSync(join(GIT, 'commondir'))).toBe(false);
  expect(existsSync(join(GIT, '.claude'))).toBe(false);
  expect(existsSync(treeQuarantine)).toBe(false);

  // every real file is untouched, and the reason is logged
  expect(readFileSync(join(GIT, 'MERGE_HEAD'), 'utf8')).toBe(`${head.out.trim()}\n`);
  expect(existsSync(join(GIT, 'MERGE_MODE'))).toBe(true);
  expect(readFileSync(join(CLONE, '.mcp.json'), 'utf8')).toBe('{ "mcpServers": {} }\n');
  expect(existsSync(join(CLONE, '.claude/settings.json'))).toBe(true);
  expect(lstatSync(join(GIT, '.mcp.json')).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(true);
  expect(line).toContain(`${join(GIT, 'MERGE_HEAD')}: not empty`);
  expect(line).toContain(`${join(GIT, 'MERGE_MODE')}: writable: not a sandbox stub`);
  expect(line).toContain(`${join(CLONE, '.mcp.json')}: not empty`);
  expect(line).toContain(`${join(CLONE, '.claude/settings.json')}: tracked`);
  expect(line).toContain(`${join(GIT, '.mcp.json')}: not a plain file (symlink)`);

  // the clone works (git sees the merge in progress) and is reported as a normal repository
  const status = git('status');
  expect(status.status, status.out).toBe(0);
  expect(status.out).toContain('merging');
  expect(git('rev-parse', '--git-common-dir').out.trim()).toBe('.git');
  expect(await brokenRows()).toEqual([]);

  // leave the clone as it was
  expect(git('rm', '-q', '--cached', '.claude/settings.json').status).toBe(0);
  for (const p of [
    join(GIT, 'MERGE_HEAD'),
    join(GIT, 'MERGE_MODE'),
    join(GIT, '.mcp.json'),
    join(CLONE, '.mcp.json'),
    join(CLONE, '.claude'),
    target,
  ])
    rmSync(p, { recursive: true, force: true });
});
