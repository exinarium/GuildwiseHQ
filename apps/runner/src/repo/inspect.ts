import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { InspectFailure, RepoInspectPayload, RepoInspectResult } from '@aom/shared';
import type { Inspection } from '../toolchain/inspect.ts';
import { dirNameFromUrl } from './clone.ts';
import type { RemoteAccess } from './remote-access.ts';

const AUTH =
  /could not read (username|password)|authentication failed|permission denied|publickey|access denied|403|401/i;
const NOT_FOUND = /repository not found|not found|does not appear to be a git repository|does not exist|404/i;

const CLONE_TIMEOUT_MS = 5 * 60_000;
const MAX_AT_ONCE = 2;

/** The plain sentence for each failure; git output never goes into an answer. */
const SAY: Partial<Record<InspectFailure, string>> = {
  not_found: 'The repository does not exist, or this computer cannot see it.',
  no_access: 'This computer has no access to the repository.',
  clone_failed: 'Getting the code stopped before it finished. Nothing was changed.',
  timeout: 'Getting the code stopped before it finished. Nothing was changed.',
  empty: 'The repository is empty, so there is nothing to read yet.',
  no_local_clone: 'That folder is no longer on this computer.',
};

export interface RepoInspectorDeps {
  /** The runner's own data folder: the temporary clone lives in `<root>/inspect/<requestId>`, never under a repository root. */
  root: string;
  access: Pick<RemoteAccess, 'probe' | 'git'>;
  /** A clone on this computer by the key of the runner's catalogue. */
  findLocal(localKey: string): Promise<{ localPath: string } | undefined>;
  /** Reads a folder (read-only) in the shared tool box and lock. */
  inspect(dir: string): Promise<Inspection>;
  /** Test hook: remove a folder. */
  rm?: (dir: string) => void;
}

/**
 * `repo.inspect`: read-only. A git address is shallow-cloned into the runner's own data folder, read and removed again;
 * a clone on this computer is read where it is. Nothing is installed, and nothing in a repository is changed.
 */
export class RepoInspector {
  private active = 0;
  private waiting: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<RepoInspectResult>>();

  constructor(private readonly deps: RepoInspectorDeps) {}

  private folder(id: string) {
    return join(this.deps.root, 'inspect', id);
  }

  /** Removes what an earlier run left behind (a runner that stopped mid-clone). */
  sweep(): void {
    const dir = join(this.deps.root, 'inspect');
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir))
      (this.deps.rm ?? ((d) => rmSync(d, { recursive: true, force: true })))(join(dir, e));
  }

  run(p: RepoInspectPayload): Promise<RepoInspectResult> {
    const running = this.inFlight.get(p.requestId);
    if (running) return running;
    const job = this.limited(() => this.inspect(p)).finally(() => this.inFlight.delete(p.requestId));
    this.inFlight.set(p.requestId, job);
    return job;
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_AT_ONCE) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private fail(repoName: string, failure: InspectFailure): RepoInspectResult {
    const message = SAY[failure];
    return {
      ok: false,
      failure,
      ...(message ? { message } : {}),
      repoName,
      stacks: [],
      starter: null,
      recognised: false,
      tools: [],
    };
  }

  private async inspect(p: RepoInspectPayload): Promise<RepoInspectResult> {
    if (p.source.kind === 'local') {
      const repoName = basename(p.source.localKey) || 'repository';
      const found = await this.deps.findLocal(p.source.localKey);
      if (!found) return this.fail(repoName, 'no_local_clone');
      return { repoName, ...(await this.deps.inspect(found.localPath)) };
    }
    const { url, forge } = p.source;
    const repoName = dirNameFromUrl(url) ?? 'repository';
    const { access } = this.deps;
    const probe = await access.probe(url, forge);
    if (!probe.exists)
      return this.fail(
        repoName,
        AUTH.test(probe.error) && !NOT_FOUND.test(probe.error.replace(/could not read/gi, ''))
          ? 'no_access'
          : 'not_found',
      );
    const tmp = this.folder(p.requestId);
    const remove = this.deps.rm ?? ((d: string) => rmSync(d, { recursive: true, force: true }));
    try {
      remove(tmp);
      mkdirSync(join(this.deps.root, 'inspect'), { recursive: true, mode: 0o700 });
      const r = await access.git(
        [
          ...(probe.auth?.args ?? []),
          'clone',
          '--depth',
          '1',
          '--single-branch',
          '--no-tags',
          '--',
          url,
          tmp,
        ],
        undefined,
        CLONE_TIMEOUT_MS,
        { GIT_LFS_SKIP_SMUDGE: '1', ...(probe.auth?.env ?? {}) },
      );
      if (r.exitCode !== 0) return this.fail(repoName, r.timedOut ? 'timeout' : 'clone_failed');
      const head = await access.git(['rev-parse', '--verify', 'HEAD'], tmp, 30_000);
      if (head.exitCode !== 0) return this.fail(repoName, 'empty');
      return { repoName, ...(await this.deps.inspect(tmp)) };
    } finally {
      remove(tmp);
    }
  }
}
