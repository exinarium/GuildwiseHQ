import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BootstrapStepPayload, BootstrapStepResultSchema } from '@aom/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type BootstrapDeps, BootstrapExecutor, toolReportsById } from '../src/bootstrap/index.ts';
import { TOOL_FOLDER_CHANGED } from '../src/toolchain/ensure.ts';
import { catalogueToolId } from '../src/toolchain/stacks.ts';

const JOB = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d01';
const PROJECT = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d02';
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });

let root: string;
let origin: string;
let clone: string;

function payload(over: Partial<BootstrapStepPayload>): BootstrapStepPayload {
  return {
    jobId: JOB,
    step: 'commit',
    attempt: 1,
    projectId: PROJECT,
    projectKey: 'SALON',
    projectName: 'Salon',
    repository: { kind: 'github', owner: null, name: 'salon' },
    workingBranch: 'main',
    commitAs: { name: 'Pat', email: 'pat@example.com' },
    repoName: 'salon',
    ...over,
  } as BootstrapStepPayload;
}

function deps(over: Partial<BootstrapDeps> = {}): BootstrapDeps {
  return {
    repoRoot: () => root,
    createRepo: vi.fn(async () => ({ ok: true, remoteUrl: 'https://github.com/acme/salon.git' })),
    createLocalRepo: vi.fn(async () => ({ ok: true, remoteUrl: origin })),
    cloneRepo: vi.fn(async () => ({ ok: true })),
    ensureTools: vi.fn(async () => []),
    createStarter: vi.fn(async (_s, parent, name) => {
      const dir = join(parent, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{}');
      return dir;
    }),
    cloneOf: async () => clone,
    identify: (f) => (readdirSync(f).includes('package.json') ? ['nextjs'] : []),
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'boot-'));
  origin = join(root, 'origin.git');
  clone = join(root, 'salon');
  sh(root, 'init', '--bare', '-b', 'main', origin);
  sh(root, 'clone', origin, clone);
});

describe('bootstrap step executor', () => {
  it('makes one first commit with the job trailer, and a second run reports the same sha', async () => {
    writeFileSync(join(clone, 'a.txt'), 'a');
    const ex = new BootstrapExecutor(deps());
    const first = await ex.run(payload({}));
    expect(first.ok).toBe(true);
    const again = await ex.run(payload({}));
    expect(again).toEqual(first);
    expect(sh(origin, 'rev-list', '--count', 'main').trim()).toBe('1');
    expect(sh(origin, 'log', '-1', '--format=%B', 'main')).toContain(`Bootstrap-Job: ${JOB}`);
  });

  it('a re-run after a failed push pushes the commit already made, and makes no second one', async () => {
    writeFileSync(join(clone, 'a.txt'), 'a');
    // origin can be read but refuses to take objects
    const objects = join(origin, 'objects');
    chmodSync(objects, 0o555);
    const ex = new BootstrapExecutor(deps());
    let first: Awaited<ReturnType<BootstrapExecutor['run']>>;
    try {
      first = await ex.run(payload({}));
    } finally {
      chmodSync(objects, 0o755);
    }
    expect(first.ok).toBe(false);
    expect(sh(clone, 'rev-list', '--count', 'main').trim()).toBe('1');
    expect(sh(origin, 'branch', '--list', 'main').trim()).toBe('');

    const again = await ex.run(payload({ attempt: 2 }));
    expect(again.ok).toBe(true);
    expect(sh(clone, 'rev-list', '--count', 'main').trim()).toBe('1');
    expect(sh(origin, 'rev-list', '--count', 'main').trim()).toBe('1');
    expect(sh(origin, 'log', '--format=%B', 'main').split(`Bootstrap-Job: ${JOB}`).length - 1).toBe(1);
  });

  it('an empty starter still gets one empty commit so the branch exists', async () => {
    const r = await new BootstrapExecutor(deps()).run(payload({}));
    expect(r.ok).toBe(true);
    expect(sh(origin, 'rev-list', '--count', 'main').trim()).toBe('1');
  });

  it('refuses when origin already has somebody else’s commit', async () => {
    const other = join(root, 'other');
    sh(root, 'clone', origin, other);
    writeFileSync(join(other, 'x'), 'x');
    sh(other, 'add', '-A');
    sh(other, '-c', 'user.name=A', '-c', 'user.email=a@b.c', 'commit', '-m', 'theirs');
    sh(other, 'push', 'origin', 'HEAD:main');
    const r = await new BootstrapExecutor(deps()).run(payload({}));
    expect(r).toMatchObject({ ok: false, code: 'repo_not_empty' });
  });

  it('answers with a code and facts only, every time', async () => {
    const results = [
      await new BootstrapExecutor(deps()).run(payload({ step: 'repository' })),
      await new BootstrapExecutor(
        deps({
          createRepo: async () => ({
            ok: false,
            error: 'fatal: https://x:ghp_secret@github.com',
            code: 'not_signed_in',
          }),
        }),
      ).run(payload({ step: 'repository' })),
      await new BootstrapExecutor(
        deps({
          createRepo: async () => {
            throw new Error('ghp_boom');
          },
        }),
      ).run(payload({ step: 'repository' })),
    ];
    for (const r of results) expect(BootstrapStepResultSchema.safeParse(r).success).toBe(true);
    expect(results[1]).toEqual({ ok: false, code: 'not_signed_in', facts: {} });
    expect(JSON.stringify(results)).not.toMatch(/ghp_|secret/);
  });

  it('the repository step passes created_not_copied on, and an error without a known code is internal', async () => {
    const step = (made: { ok: false; error: string; code?: string }) =>
      new BootstrapExecutor(deps({ createRepo: async () => made })).run(
        payload({ step: 'repository', repository: { kind: 'github', owner: 'acme', name: 'salon' } }),
      );
    expect(
      await step({ ok: false, error: 'x was created on GitHub but ...', code: 'created_not_copied' }),
    ).toEqual({
      ok: false,
      code: 'created_not_copied',
      facts: {},
    });
    expect(await step({ ok: false, error: 'Unknown JSON field: "databaseId"' })).toEqual({
      ok: false,
      code: 'internal',
      facts: {},
    });
    expect(await step({ ok: false, error: 'odd', code: 'something_new' })).toMatchObject({
      code: 'internal',
    });
    expect(await step({ ok: false, error: 'gh repo create failed', code: 'create_refused' })).toMatchObject({
      code: 'create_refused',
    });
  });

  it('the repository step creates without a first commit (the job makes its own)', async () => {
    const createRepo = vi.fn(async () => ({ ok: true, remoteUrl: 'https://github.com/acme/salon.git' }));
    const r = await new BootstrapExecutor(deps({ createRepo })).run(
      payload({ step: 'repository', repository: { kind: 'github', owner: 'acme', name: 'salon' } }),
    );
    expect(createRepo).toHaveBeenCalledWith(
      expect.objectContaining({ firstCommit: false, requestId: JOB, name: 'acme/salon' }),
    );
    expect(r).toMatchObject({ ok: true, facts: { repoFullName: 'acme/salon' } });
  });

  it('a local repository reports a folder under the home folder only', async () => {
    const r = await new BootstrapExecutor(
      deps({
        createLocalRepo: async () => ({ ok: true, remoteUrl: origin, localPath: '/srv/elsewhere/salon' }),
      }),
    ).run(payload({ step: 'repository', repository: { kind: 'local', name: 'salon' } }));
    expect(r).toEqual({ ok: true, remoteUrl: origin, facts: {} });
  });

  it('the starter step does not run create again when the files are there', async () => {
    writeFileSync(join(clone, 'package.json'), '{}');
    const d = deps();
    const r = await new BootstrapExecutor(d).run(payload({ step: 'starter', starter: { id: 'nextjs' } }));
    expect(r.ok).toBe(true);
    expect(d.createStarter).not.toHaveBeenCalled();
  });

  it('the starter step moves the created files into the clone, and reports a failing create with its exit code', async () => {
    const ok = await new BootstrapExecutor(deps()).run(
      payload({ step: 'starter', starter: { id: 'nextjs' } }),
    );
    expect(ok.ok).toBe(true);
    expect(readdirSync(clone)).toContain('package.json');
    const clone2 = join(root, 'second');
    sh(root, 'clone', origin, clone2);
    const bad = await new BootstrapExecutor(
      deps({
        cloneOf: async () => clone2,
        createStarter: async () => {
          throw Object.assign(new Error('x'), { exitCode: 7 });
        },
      }),
    ).run(payload({ step: 'starter', starter: { id: 'nextjs' } }));
    expect(bad).toEqual({ ok: false, code: 'starter_failed', facts: { exitCode: 7 } });
  });

  it('a folder with other files is not touched', async () => {
    writeFileSync(join(clone, 'notes.txt'), 'mine');
    const r = await new BootstrapExecutor(deps()).run(
      payload({ step: 'starter', starter: { id: 'nextjs' } }),
    );
    expect(r).toMatchObject({ ok: false, code: 'folder_exists' });
  });

  it('tools: a download failure is a code with the tool and counts; waiting tools are held', async () => {
    const tools = [
      { id: 'node', version: '22.0.0' },
      { id: 'playwright-browser', version: '1.0.0' },
    ];
    const failed = await new BootstrapExecutor(
      deps({
        ensureTools: async () => [
          { tool: 'node', status: 'ok' },
          { tool: 'playwright-browser', status: 'failed', detail: 'download stopped: connection reset' },
        ],
      }),
    ).run(payload({ step: 'tools', tools }));
    expect(failed).toEqual({
      ok: false,
      code: 'download_failed',
      facts: { toolId: 'playwright-browser', toolsDone: 1, toolsTotal: 2 },
    });
    const held = await new BootstrapExecutor(
      deps({
        ensureTools: async () => [
          { tool: 'node', status: 'ok' },
          { tool: 'playwright-browser', status: 'needs_access' },
        ],
      }),
    ).run(payload({ step: 'tools', tools }));
    expect(held).toMatchObject({ ok: true, held: true, facts: { waitingOnDesk: 1 } });
    const ok = await new BootstrapExecutor(
      deps({
        ensureTools: async () => [
          { tool: 'node', status: 'installed' },
          { tool: 'playwright-browser', status: 'ok' },
        ],
      }),
    ).run(payload({ step: 'tools', tools }));
    expect(ok).toEqual({ ok: true, facts: { toolsDone: 2, toolsTotal: 2 } });
  });

  it('tools: a wanted tool the installer did not report on fails the step (never done with 0 of 1)', async () => {
    const tools = [{ id: 'go', version: '1.22' }];
    const nothing = await new BootstrapExecutor(deps({ ensureTools: async () => [] })).run(
      payload({ step: 'tools', tools }),
    );
    expect(nothing).toEqual({
      ok: false,
      code: 'tool_install_failed',
      facts: { toolId: 'go', toolsDone: 0, toolsTotal: 1 },
    });
    const otherOnly = await new BootstrapExecutor(
      deps({ ensureTools: async () => [{ tool: 'node', status: 'ok' }] }),
    ).run(payload({ step: 'tools', tools }));
    expect(otherOnly).toMatchObject({ ok: false, code: 'tool_install_failed', facts: { toolsDone: 0 } });
  });

  it('tools: a tool skipped while waiting for another fails; a skip with nothing to install counts as done', async () => {
    const tools = [{ id: 'playwright-browser', version: '1.0.0' }];
    const blocked = await new BootstrapExecutor(
      deps({
        ensureTools: async () => [
          { tool: 'playwright-browser', status: 'skipped', detail: 'waiting for Node.js' },
        ],
      }),
    ).run(payload({ step: 'tools', tools }));
    expect(blocked).toMatchObject({ ok: false, code: 'tool_install_failed', facts: { toolsDone: 0 } });
    const nothingHere = await new BootstrapExecutor(
      deps({
        ensureTools: async () => [
          { tool: 'playwright-browser', status: 'skipped', detail: 'no pinned browser for this platform' },
        ],
      }),
    ).run(payload({ step: 'tools', tools }));
    expect(nothingHere).toEqual({ ok: true, facts: { toolsDone: 1, toolsTotal: 1 } });
  });
});

describe('toolReportsById', () => {
  const idOf = (name: string) => catalogueToolId(name);

  it('maps the installer display names to the catalogue ids and keeps only the wanted tools', () => {
    expect(
      toolReportsById(
        ['go'],
        [
          { stack: 'go', tool: 'Go', status: 'failed', detail: TOOL_FOLDER_CHANGED },
          { stack: 'node', tool: 'Node.js', status: 'ok' },
        ],
        idOf,
      ),
    ).toEqual([{ tool: 'go', status: 'failed', detail: TOOL_FOLDER_CHANGED }]);
  });

  it('leaves out the repository lines, even when the repository is named like a tool', () => {
    expect(
      toolReportsById(
        ['go'],
        [{ stack: 'repository', tool: 'go', status: 'failed', detail: 'the repository is empty' }],
        idOf,
      ),
    ).toEqual([]);
  });

  it('the failed Go install of a tool folder that did not verify fails the tools step', async () => {
    const r = await new BootstrapExecutor(
      deps({
        ensureTools: async () =>
          toolReportsById(
            ['go'],
            [{ stack: 'extra', tool: 'Go', status: 'failed', detail: TOOL_FOLDER_CHANGED }],
            idOf,
          ),
      }),
    ).run(payload({ step: 'tools', tools: [{ id: 'go', version: '1.22' }] }));
    expect(r).toMatchObject({ ok: false, facts: { toolId: 'go', toolsDone: 0, toolsTotal: 1 } });
  });
});
