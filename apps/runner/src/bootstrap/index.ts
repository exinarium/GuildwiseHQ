import { mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type BootstrapErrorCode,
  type BootstrapFacts,
  type BootstrapStepPayload,
  type BootstrapStepResult,
  type CommitAs,
  type RepoCreateLocalPayload,
  type RepoCreatePayload,
  type RepoCreateResult,
  STARTERS,
  type Starter,
} from '@aom/shared';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import { commitEnv, resolveCommitIdentity } from '../git/identity.ts';
import { commitUpload } from './upload-commit.ts';

/** The bootstrap trailer of the first version: a re-run finds it on origin and reports done with the same sha. */
export const BOOTSTRAP_TRAILER = 'Bootstrap-Job';

const FAIL_CODES: readonly BootstrapErrorCode[] = [
  'not_signed_in',
  'no_default_owner',
  'outside_limit',
  'repo_exists_other',
  'folder_exists',
  'create_refused',
  'clone_failed',
];
const asCode = (c: string | undefined): BootstrapErrorCode =>
  FAIL_CODES.includes(c as BootstrapErrorCode) ? (c as BootstrapErrorCode) : 'create_refused';

/** `~`-relative display of a folder under the user's home; anything else is not shown. */
export const homeRelative = (p: string): string | undefined => {
  const home = homedir();
  return p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : undefined;
};

export interface ToolRunReport {
  tool: string;
  status: 'ok' | 'installed' | 'missing' | 'failed' | 'needs_access' | 'skipped';
  detail?: string | undefined;
}

/**
 * The installer reports a tool under its display name ("Go"); the bootstrap step asks for catalogue ids ("go"). Keeps
 * only the wanted tools, keyed by id; entries of other tools and of the repository itself are left out.
 */
export function toolReportsById(
  wantedIds: readonly string[],
  reports: readonly {
    stack?: string;
    tool: string;
    status: ToolRunReport['status'];
    detail?: string | undefined;
  }[],
  idOf: (name: string) => string | null,
): ToolRunReport[] {
  const out: ToolRunReport[] = [];
  for (const r of reports) {
    // the repository's own lines (still empty at this step) are named after the repository, not a tool
    if (r.stack === 'repository') continue;
    const id = wantedIds.includes(r.tool) ? r.tool : idOf(r.tool);
    if (!id || !wantedIds.includes(id) || out.some((o) => o.tool === id)) continue;
    out.push({ tool: id, status: r.status, ...(r.detail !== undefined ? { detail: r.detail } : {}) });
  }
  return out;
}

export interface BootstrapDeps {
  repoRoot: () => string | undefined;
  createRepo: (p: RepoCreatePayload) => Promise<RepoCreateResult>;
  createLocalRepo: (p: RepoCreateLocalPayload) => Promise<RepoCreateResult>;
  /** Clone an existing repository; answers the folder or a failure. */
  cloneRepo: (p: BootstrapStepPayload) => Promise<{ ok: boolean; localPath?: string }>;
  /** The tool step: the runner's own installer (the same path as `env.ensure`, tools only). */
  ensureTools: (p: BootstrapStepPayload) => Promise<ToolRunReport[]>;
  /** Runs the starter's create steps in the tool box, in `parent/name`. Throws `{ exitCode?, timedOut? }`. */
  createStarter: (starter: Starter, parent: string, name: string) => Promise<string>;
  /** The clone folder of the project's repository (by name), once it exists. */
  cloneOf: (p: BootstrapStepPayload) => Promise<string | undefined>;
  /** The starters a folder looks like. */
  identify: (folder: string) => string[];
  /** The bytes of one stored part of a web-game upload, for the starter step of a project made from it. */
  downloadGameUploadPart?: (uploadId: string, n: number, jobId: string) => Promise<Buffer>;
  log?: (msg: string) => void;
}

const git = (cwd: string, args: string[]) =>
  execa('git', hardenedGitArgs(args), {
    cwd,
    reject: false,
    stdin: 'ignore',
    timeout: 120_000,
    env: { ...process.env, ...GIT_HARDEN_ENV },
  });

const fail = (code: BootstrapErrorCode, facts: BootstrapFacts = {}): BootstrapStepResult => ({
  ok: false,
  code,
  facts,
});

/**
 * One machine step of a bootstrap job. Every step looks at what is already there first, so a command the queue sends
 * again after a restart finishes with "done" and never does the work twice. Answers carry a code and facts only: no
 * free text, no path outside the home folder, no credential.
 */
export class BootstrapExecutor {
  constructor(private readonly deps: BootstrapDeps) {}

  async run(p: BootstrapStepPayload): Promise<BootstrapStepResult> {
    try {
      switch (p.step) {
        case 'repository':
          return await this.repository(p);
        case 'tools':
          return await this.tools(p);
        case 'starter':
          return await this.starter(p);
        case 'commit':
          return await this.commit(p);
      }
    } catch (err) {
      this.deps.log?.(`bootstrap ${p.step}: ${err instanceof Error ? err.message : String(err)}`);
      return fail('internal');
    }
  }

  private async repository(p: BootstrapStepPayload): Promise<BootstrapStepResult> {
    const r = p.repository;
    if (r.kind === 'none') return { ok: true, facts: { notApplicable: true } };
    if (r.kind === 'github') {
      const name = r.owner ? `${r.owner}/${r.name}` : r.name;
      const made = await this.deps.createRepo({
        requestId: p.jobId,
        name,
        visibility: 'private',
        projectKey: p.projectKey,
        projectName: p.projectName,
        branch: p.workingBranch,
        commitAs: p.commitAs ?? null,
        firstCommit: false,
      } as RepoCreatePayload);
      if (!made.ok || !made.remoteUrl) {
        this.deps.log?.(`bootstrap repository: ${made.error ?? 'refused'}`);
        return fail(asCode(made.code));
      }
      const full = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(made.remoteUrl)?.[1];
      return { ok: true, remoteUrl: made.remoteUrl, facts: full ? { repoFullName: full.slice(0, 200) } : {} };
    }
    if (r.kind === 'local') {
      const made = await this.deps.createLocalRepo({
        requestId: p.jobId,
        name: r.name,
        projectKey: p.projectKey,
        projectName: p.projectName,
        branch: p.workingBranch,
        commitAs: p.commitAs ?? null,
        firstCommit: false,
      });
      if (!made.ok || !made.remoteUrl) {
        this.deps.log?.(`bootstrap repository: ${made.error ?? 'refused'}`);
        return fail(asCode(made.code));
      }
      const folder = made.localPath ? homeRelative(made.localPath) : undefined;
      return { ok: true, remoteUrl: made.remoteUrl, facts: folder ? { localFolder: folder } : {} };
    }
    const cloned = await this.deps.cloneRepo(p);
    if (!cloned.ok) return fail('clone_failed');
    return { ok: true, facts: { existing: true, repoFullName: r.name.slice(0, 200) } };
  }

  private async tools(p: BootstrapStepPayload): Promise<BootstrapStepResult> {
    const wanted = p.tools ?? [];
    const reports = await this.deps.ensureTools(p);
    // one answer per wanted tool; a wanted tool the installer did not report on was not installed
    const mine: ToolRunReport[] = wanted.map(
      (w) =>
        reports.find((t) => t.tool === w.id) ?? {
          tool: w.id,
          status: 'missing',
          detail: 'not installed',
        },
    );
    const total = wanted.length;
    // a skip "waiting for" another tool means that tool is not there; any other skip has nothing to install here
    const blocked = (t: ToolRunReport) => t.status === 'skipped' && /^waiting for/i.test(t.detail ?? '');
    const done = mine.filter(
      (t) => t.status === 'ok' || t.status === 'installed' || (t.status === 'skipped' && !blocked(t)),
    ).length;
    const bad = mine.find((t) => t.status === 'failed' || t.status === 'missing' || blocked(t));
    if (bad) {
      const d = bad.detail ?? '';
      const code: BootstrapErrorCode = /checksum/i.test(d)
        ? 'checksum_failed'
        : /download|network|connect|timed? ?out|reset|ECONN/i.test(d)
          ? 'download_failed'
          : /unsupported|not supported/i.test(d)
            ? 'tool_unsupported'
            : /declin/i.test(d)
              ? 'tools_declined'
              : /policy|not allowed|never/i.test(d)
                ? 'tool_not_allowed'
                : 'tool_install_failed';
      this.deps.log?.(`bootstrap tools: ${bad.tool}: ${d}`);
      return fail(code, { toolId: bad.tool.slice(0, 60), toolsDone: done, toolsTotal: total });
    }
    const waiting = mine.filter((t) => t.status === 'needs_access').length;
    if (waiting > 0)
      return { ok: true, held: true, facts: { waitingOnDesk: waiting, toolsDone: done, toolsTotal: total } };
    return { ok: true, facts: { toolsDone: done, toolsTotal: total } };
  }

  private async starter(p: BootstrapStepPayload): Promise<BootstrapStepResult> {
    if (p.upload) {
      const clone = await this.deps.cloneOf(p);
      if (!clone) return fail('create_refused');
      return commitUpload(clone, p, this.deps);
    }
    const id = p.starter?.id;
    const starter = STARTERS.find((s) => s.id === id);
    if (!starter || starter.id === 'empty') return { ok: true, facts: { notApplicable: true } };
    const clone = await this.deps.cloneOf(p);
    if (!clone) return fail('create_refused');
    // a re-run: the files are there and look like the starter
    if (this.deps.identify(clone).includes(starter.id)) return { ok: true, facts: {} };
    const others = readdirSync(clone).filter((f) => f !== '.git');
    if (others.length > 0) return fail('folder_exists');
    const name = p.repoName ?? 'app';
    const tmp = mkdtempSync(join(clone, '..', '.starter-'));
    try {
      const made = await this.deps.createStarter(starter, tmp, name);
      for (const f of readdirSync(made)) if (f !== '.git') renameSync(join(made, f), join(clone, f));
    } catch (err) {
      const e = err as { exitCode?: number; timedOut?: boolean; output?: string };
      this.deps.log?.(`bootstrap starter: ${e.output ?? (err instanceof Error ? err.message : String(err))}`);
      return fail(
        e.timedOut ? 'starter_timeout' : 'starter_failed',
        e.exitCode !== undefined ? { exitCode: e.exitCode } : {},
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return { ok: true, facts: {} };
  }

  private async commit(p: BootstrapStepPayload): Promise<BootstrapStepResult> {
    const clone = await this.deps.cloneOf(p);
    if (!clone) return fail('create_refused');
    const branch = p.workingBranch;
    const marker = `${BOOTSTRAP_TRAILER}: ${p.jobId}`;
    const tip = async (ref: string) => {
      const r = await git(clone, ['log', '-1', '--format=%H%n%B', ref, '--']);
      return r.exitCode === 0 ? String(r.stdout) : '';
    };
    const remote = await git(clone, ['ls-remote', '--heads', 'origin', branch]);
    if (remote.exitCode !== 0) return fail('origin_unreachable');
    const remoteSha = String(remote.stdout).trim().split(/\s+/)[0] ?? '';
    if (remoteSha) {
      // origin has a commit: ours (a re-run) or somebody else's
      await git(clone, ['fetch', 'origin', branch]);
      const text = await tip('FETCH_HEAD');
      if (text.includes(marker)) return { ok: true, facts: { sha: remoteSha.slice(0, 40) } };
      return fail('repo_not_empty');
    }
    // a re-run after a failed or interrupted push: the commit is already made here, only the push is left
    const madeHere = (await tip(`refs/heads/${branch}`)).includes(marker);
    if (!madeHere) {
      const made = await this.makeCommit(clone, p, branch, marker);
      if (made) return made;
    } else {
      const head = await git(clone, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
      if (head.exitCode !== 0) return fail('create_refused');
    }
    const push = await git(clone, ['push', '-u', 'origin', branch]);
    if (push.exitCode !== 0) {
      this.deps.log?.(`bootstrap commit: ${String(push.stderr).slice(0, 300)}`);
      return fail(
        /could not (read|resolve)|unable to access|connect|does not appear to be a git repository/i.test(
          String(push.stderr),
        )
          ? 'origin_unreachable'
          : 'push_refused',
      );
    }
    const sha = String((await git(clone, ['rev-parse', 'HEAD'])).stdout).trim();
    return { ok: true, facts: /^[0-9a-f]{7,64}$/.test(sha) ? { sha } : {} };
  }

  /** Makes the one first commit; returns a failure, or nothing when the commit is there. */
  private async makeCommit(
    clone: string,
    p: BootstrapStepPayload,
    branch: string,
    marker: string,
  ): Promise<BootstrapStepResult | undefined> {
    const tip = async (ref: string) => {
      const r = await git(clone, ['log', '-1', '--format=%H%n%B', ref, '--']);
      return r.exitCode === 0 ? String(r.stdout) : '';
    };
    const who = await resolveCommitIdentity(clone, (p.commitAs ?? null) as CommitAs | null, null);
    if (!who) return fail('no_identity');
    const head = await git(clone, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    if (head.exitCode !== 0) return fail('create_refused');
    await git(clone, ['add', '-A']);
    const commit = await execa(
      'git',
      hardenedGitArgs([
        '-c',
        `user.name=${who.name}`,
        '-c',
        `user.email=${who.email}`,
        'commit',
        '--allow-empty',
        '-m',
        `Initial commit\n\n${marker}`,
      ]),
      {
        cwd: clone,
        reject: false,
        stdin: 'ignore',
        env: { ...process.env, ...GIT_HARDEN_ENV, ...commitEnv(who) },
      },
    );
    if (commit.exitCode !== 0 && !(await tip('HEAD')).includes(marker)) return fail('create_refused');
    return undefined;
  }
}
