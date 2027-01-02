import { PR_LIST_LIMIT, RepoListPrsResultSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { GitHubForge, MemoryTokenStore } from '../src/forge/index.ts';
import { listOpenPrs } from '../src/forge/list-prs.ts';
import type { ForgeEnv, RemoteRepo } from '../src/forge/types.ts';
import type { ExecOptions, ExecResult, Executor } from '../src/toolchain/exec.ts';
import { ghJsonFieldError } from './gh-json-fields.ts';

/** Scripted CLI: rules are matched against "cmd arg arg ..."; nothing runs for real. */
class FakeExec implements Executor {
  calls: string[] = [];
  constructor(private readonly rules: Array<[RegExp, Partial<ExecResult>]> = []) {}
  async run(cmd: string, args: string[], _opts?: ExecOptions): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    const badJson = /(^|\/)gh$/.test(cmd) ? ghJsonFieldError(args) : null;
    if (badJson) return badJson;
    for (const [re, r] of this.rules) if (re.test(line)) return { exitCode: 0, stdout: '', stderr: '', ...r };
    return { exitCode: 127, stdout: '', stderr: 'not found' };
  }
}

const env = (exec: Executor): ForgeEnv => ({
  exec,
  fetch: (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
  tokens: new MemoryTokenStore(),
  now: () => new Date('2026-11-12T08:00:00Z'),
  processEnv: {},
});

const repo: RemoteRepo = {
  kind: 'github',
  host: 'github.com',
  fullName: 'acme/web',
  url: 'https://github.com/acme/web.git',
};

const ghRow = (n: number) => ({
  number: n,
  url: `https://github.com/acme/web/pull/${n}`,
  title: `Change ${n}`,
  author: { login: 'octo' },
  headRefName: `feature/${n}`,
  baseRefName: 'main',
  createdAt: '2026-11-12T07:00:00Z',
});

const payload = {
  requestId: '00000000-0000-4000-8000-000000000001',
  repoId: '00000000-0000-4000-8000-000000000002',
  remoteUrlNormalized: 'github.com/acme/web',
};

describe('GitHub lists open pull requests (gh stubbed)', () => {
  it('maps gh pr list JSON and asks for one more than the limit', async () => {
    const x = new FakeExec([
      [/^gh pr list/, { stdout: JSON.stringify([ghRow(7), { ...ghRow(8), author: null }]) }],
    ]);
    const out = await new GitHubForge(env(x)).listOpenChanges(repo, 5);
    expect(out.complete).toBe(true);
    expect(out.changes).toEqual([
      {
        id: '7',
        url: 'https://github.com/acme/web/pull/7',
        title: 'Change 7',
        author: 'octo',
        head: 'feature/7',
        base: 'main',
        createdAt: '2026-11-12T07:00:00Z',
      },
      expect.objectContaining({ id: '8', author: null }),
    ]);
    const call = x.calls.find((c) => c.startsWith('gh pr list'));
    expect(call).toContain('--repo acme/web');
    expect(call).toContain('--state open');
    expect(call).toContain('--limit 6');
  });

  it('is not complete when there are more than the limit', async () => {
    const x = new FakeExec([[/^gh pr list/, { stdout: JSON.stringify([ghRow(1), ghRow(2), ghRow(3)]) }]]);
    const out = await new GitHubForge(env(x)).listOpenChanges(repo, 2);
    expect(out.complete).toBe(false);
    expect(out.changes.map((c) => c.id)).toEqual(['1', '2']);
  });

  it('a gh failure throws', async () => {
    const x = new FakeExec([[/^gh pr list/, { exitCode: 1, stderr: 'HTTP 401' }]]);
    await expect(new GitHubForge(env(x)).listOpenChanges(repo, 2)).rejects.toThrow(/gh pr list failed/);
  });
});

describe('repo.list_prs answer', () => {
  it('lists through the forge of the clone, within the shared limit, as a valid result', async () => {
    const x = new FakeExec([[/^gh pr list/, { stdout: JSON.stringify([ghRow(4)]) }]]);
    const out = await listOpenPrs({ payload, remoteUrl: 'git@github.com:acme/web.git', forgeEnv: env(x) });
    expect(RepoListPrsResultSchema.parse(out)).toMatchObject({ ok: true, complete: true });
    expect(out.ok && out.changes.map((c) => c.id)).toEqual(['4']);
    expect(x.calls.find((c) => c.startsWith('gh pr list'))).toContain(`--limit ${PR_LIST_LIMIT + 1}`);
  });

  it('reads the heads of the branches asked for and the pull request each head merged; an unreadable branch is left out', async () => {
    const head = 'c'.repeat(40);
    const x = new FakeExec([
      [/^gh pr list/, { stdout: '[]' }],
      [/^gh api repos\/acme\/web\/branches\/main --jq/, { stdout: `${head}\n` }],
      [/^gh api repos\/acme\/web\/branches\/gone/, { exitCode: 1, stderr: 'HTTP 404' }],
      [
        /^gh api repos\/acme\/web\/commits\/c+\/pulls/,
        {
          stdout: JSON.stringify([
            { number: 3, merge_commit_sha: 'd'.repeat(40) },
            { number: 7, merge_commit_sha: head },
          ]),
        },
      ],
    ]);
    const out = await listOpenPrs({
      payload: { ...payload, branches: ['main', 'gone'] },
      remoteUrl: 'git@github.com:acme/web.git',
      forgeEnv: env(x),
    });
    expect(RepoListPrsResultSchema.parse(out)).toMatchObject({
      ok: true,
      branches: [{ name: 'main', headSha: head, mergedPr: 7 }],
    });
    // without branches asked for, nothing extra is read
    const plain = await listOpenPrs({ payload, remoteUrl: 'git@github.com:acme/web.git', forgeEnv: env(x) });
    expect(plain.ok && 'branches' in plain).toBe(false);
  });

  it('no clone here is an answer', async () => {
    const out = await listOpenPrs({ payload, remoteUrl: null, forgeEnv: env(new FakeExec()) });
    expect(out).toEqual({ ok: false, reason: 'no_clone' });
  });

  it('a git host without pull request listing answers unsupported', async () => {
    const out = await listOpenPrs({
      payload: { ...payload, remoteUrlNormalized: 'gitlab.com/acme/web' },
      remoteUrl: 'https://gitlab.com/acme/web.git',
      forgeEnv: env(new FakeExec()),
    });
    expect(out).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('a missing gh is not connected, any other failure is an error', async () => {
    const missing = await listOpenPrs({
      payload,
      remoteUrl: 'https://github.com/acme/web.git',
      forgeEnv: env(new FakeExec()),
    });
    expect(missing).toMatchObject({ ok: false, reason: 'not_connected' });
    const failing = await listOpenPrs({
      payload,
      remoteUrl: 'https://github.com/acme/web.git',
      forgeEnv: env(new FakeExec([[/^gh pr list/, { exitCode: 1, stderr: 'boom' }]])),
    });
    expect(failing).toMatchObject({ ok: false, reason: 'error' });
    expect(RepoListPrsResultSchema.safeParse(failing).success).toBe(true);
  });
});

describe('the repository visibility (GWP-517)', () => {
  const viewRule = /^gh repo view acme\/web --json visibility --jq \.visibility/;

  it.each([
    ['PUBLIC\n', 'public'],
    ['PRIVATE\n', 'private'],
    ['INTERNAL\n', 'internal'],
  ])('gh answer %j is %s', async (stdout, visibility) => {
    const x = new FakeExec([[viewRule, { stdout }]]);
    expect(await new GitHubForge(env(x)).repoVisibility(repo)).toBe(visibility);
  });

  it('an unknown answer, or a failed gh, is unknown (null)', async () => {
    const odd = new FakeExec([[viewRule, { stdout: 'SECRET\n' }]]);
    expect(await new GitHubForge(env(odd)).repoVisibility(repo)).toBeNull();
    const failed = new FakeExec([[viewRule, { exitCode: 1, stderr: 'HTTP 404' }]]);
    expect(await new GitHubForge(env(failed)).repoVisibility(repo)).toBeNull();
  });

  it('the answer of repo.list_prs carries the visibility when it is read', async () => {
    const x = new FakeExec([
      [/^gh pr list/, { stdout: JSON.stringify([ghRow(4)]) }],
      [viewRule, { stdout: 'PRIVATE\n' }],
    ]);
    const out = await listOpenPrs({ payload, remoteUrl: 'git@github.com:acme/web.git', forgeEnv: env(x) });
    expect(RepoListPrsResultSchema.parse(out)).toMatchObject({ ok: true, visibility: 'private' });
  });

  it('an unreadable visibility is left out and never fails the list', async () => {
    const x = new FakeExec([
      [/^gh pr list/, { stdout: JSON.stringify([ghRow(4)]) }],
      [viewRule, { exitCode: 1, stderr: 'HTTP 500' }],
    ]);
    const out = await listOpenPrs({ payload, remoteUrl: 'git@github.com:acme/web.git', forgeEnv: env(x) });
    expect(RepoListPrsResultSchema.parse(out)).toMatchObject({ ok: true, complete: true });
    expect(out.ok && 'visibility' in out).toBe(false);
    expect(out.ok && out.changes.map((c) => c.id)).toEqual(['4']);
  });
});
