import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ReleasePreparePayload } from '@aom/shared';
import { fillDeploySubmodules } from '../delivery/submodules.ts';
import type { FindRepo } from '../git/submodule-fill.ts';
import { stripDeployEnv } from '../policy/deploy-pin.ts';

/**
 * `release.prepare` (R30, W14 contract): package the runner of a shipped release for one deploy target with that target's
 * PUBLIC key, in a clean worktree of this workstation's clone at the release commit:
 *   bash scripts/package-runner.sh --pubkey <target.pub> --out <worktree>/<dir of artefact>
 * The package step is repository code that runs outside the sandbox, so the command is a held item (local yes). The
 * worktree stays: the tgz and the manifest stay on this workstation, and `release.sign` signs exactly that manifest.
 */

export const RELEASE_PREP_DIR = 'release-prep';

export type PrepareExec = (
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number | null; output: string }>;

const realExec: PrepareExec = (cmd, args, o) =>
  new Promise((done) => {
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const add = (d: Buffer) => {
      output = (output + String(d)).slice(-8000);
    };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const t = setTimeout(() => p.kill('SIGKILL'), o.timeoutMs);
    p.on('error', (err) => {
      clearTimeout(t);
      done({ code: null, output: String(err) });
    });
    p.on('close', (code) => {
      clearTimeout(t);
      done({ code, output });
    });
  });

/** A path inside `root` (after resolving links of what exists), or null. */
export function insideRoot(root: string, path: string): string | null {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const r = real(root);
  const p = real(path);
  return p === r || p.startsWith(r + sep) ? p : null;
}

/** The artefact path of the payload: relative, no `..`, inside the worktree. */
export function artefactInWorktree(worktree: string, artefact: string): string | null {
  if (isAbsolute(artefact) || artefact.split(/[\\/]+/).some((s) => s === '..' || s === '')) return null;
  const abs = resolve(worktree, artefact);
  return relative(worktree, abs).startsWith('..') ? null : abs;
}

export async function prepareRelease(o: {
  payload: ReleasePreparePayload;
  repoPath: string;
  /** `<data dir>/release-prep`: every prepared artefact lives under it (release.sign signs nothing else). */
  workRoot: string;
  git: (cwd: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  exec?: PrepareExec;
  /** Finds this workstation's clone of a submodule's repository, so it is filled from there (without: from its own url). */
  findRepo?: FindRepo;
}): Promise<{ artefactPath: string; manifest: string; sha256: string; sourceCommit: string | null }> {
  const p = o.payload;
  const dir = join(o.workRoot, `${p.releaseId}-${p.targetId}`);
  const artefactPath = artefactInWorktree(dir, p.artefact);
  if (!artefactPath) throw new Error(`the artefact path ${p.artefact} is not a path inside the repository`);
  mkdirSync(o.workRoot, { recursive: true, mode: 0o700 });
  if (existsSync(dir)) {
    await o.git(o.repoPath, ['worktree', 'remove', '--force', dir]);
    rmSync(dir, { recursive: true, force: true });
    await o.git(o.repoPath, ['worktree', 'prune']);
  }
  // a tagged release is packaged AT its tag: the tag must still point at the released commit
  let ref = p.commit;
  if (p.tag) {
    ref = p.tagCommit ?? p.commit;
    await verifyTag(o.git, o.repoPath, p.tag, ref);
  }
  if ((await o.git(o.repoPath, ['cat-file', '-e', `${ref}^{commit}`])).exitCode !== 0)
    await o.git(o.repoPath, ['fetch', 'origin']);
  const add = await o.git(o.repoPath, ['worktree', 'add', '--detach', dir, ref]);
  if (add.exitCode !== 0)
    throw new Error(`could not check out ${ref.slice(0, 12)}: ${add.stderr.trim().slice(0, 300)}`);
  // a repository that holds the core as a submodule (the cloud) has it empty after a checkout: fill it at its pinned commit
  if (existsSync(join(dir, '.gitmodules'))) {
    const err = await fillDeploySubmodules(dir, o.repoPath, o.findRepo ?? (async () => undefined));
    if (err) throw new Error(`could not fill the submodules of ${p.tag ?? ref.slice(0, 12)}: ${err}`);
  }
  const pkgDir = await findRunnerSource(o.git, dir);
  const script = join(pkgDir, 'scripts', 'package-runner.sh');
  const pub = `${dir}.pub`;
  writeFileSync(pub, `untrusted comment: minisign public key ${p.keyId}\n${p.publicKey}\n`, { mode: 0o644 });
  const out = dirname(artefactPath);
  const r = await (o.exec ?? realExec)('bash', [script, '--pubkey', pub, '--out', out], {
    cwd: pkgDir,
    env: stripDeployEnv(process.env, process.env.PATH),
    timeoutMs: 45 * 60_000,
  });
  if (r.code !== 0)
    throw new Error(`the package step failed (exit ${r.code ?? 'none'}): ${r.output.trim().slice(-500)}`);
  if (!existsSync(artefactPath)) throw new Error(`the package step wrote no ${p.artefact}`);
  const manifest = readFileSync(artefactPath, 'utf8');
  let version: unknown;
  let source: unknown;
  try {
    const m = JSON.parse(manifest) as { version?: unknown; source?: { commit?: unknown } };
    version = m.version;
    source = m.source?.commit;
  } catch {
    throw new Error(`${p.artefact} is not a release manifest`);
  }
  if (version !== p.version) throw new Error(`the package step built ${String(version)}, not ${p.version}`);
  // where the build came from: a manifest that names another source commit than the one checked out is refused
  const head = await o.git(pkgDir, ['rev-parse', 'HEAD']);
  const built = head.exitCode === 0 ? head.stdout.trim() : null;
  if (typeof source === 'string' && built && source !== built)
    throw new Error(
      `the package step reports source ${source}, but the source of the Guildwise app is at ${built}`,
    );
  return {
    artefactPath,
    manifest,
    sha256: createHash('sha256').update(manifest).digest('hex'),
    sourceCommit: built,
  };
}

/** The tag resolves to the released commit, fetched from origin when this clone lacks it; a moved tag is refused. */
async function verifyTag(git: PrepareGit, repoPath: string, tag: string, expected: string): Promise<void> {
  const resolveTag = () => git(repoPath, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
  let r = await resolveTag();
  if (r.exitCode !== 0) {
    // an explicit refspec without `+`: a local tag at another commit makes the fetch fail instead of being overwritten
    const f = await git(repoPath, ['fetch', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
    r = await resolveTag();
    if (r.exitCode !== 0)
      throw new Error(
        `the tag ${tag} is not in this clone and could not be fetched${f.exitCode !== 0 ? `: ${f.stderr.trim().slice(0, 200)}` : ''}`,
      );
  }
  const at = r.stdout.trim();
  if (at !== expected)
    throw new Error(
      `the tag ${tag} points at ${at}, not the released commit ${expected}: it was moved; nothing was packaged`,
    );
}

type PrepareGit = (
  cwd: string,
  args: string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/**
 * The folder that holds the runner source: the checkout itself (the core repository), else the one submodule with
 * scripts/package-runner.sh and apps/runner/src/version.ts (the cloud holds the core at core/).
 */
async function findRunnerSource(git: PrepareGit, dir: string): Promise<string> {
  if (existsSync(join(dir, 'scripts', 'package-runner.sh'))) return dir;
  const paths = await git(dir, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
  const found: string[] = [];
  if (paths.exitCode === 0)
    for (const line of paths.stdout.split('\n')) {
      const rel = line.trim().split(/\s+/).slice(1).join(' ');
      if (!rel) continue;
      const abs = insideRoot(dir, join(dir, rel));
      if (
        abs &&
        existsSync(join(abs, 'scripts', 'package-runner.sh')) &&
        existsSync(join(abs, 'apps', 'runner', 'src', 'version.ts'))
      )
        found.push(abs);
    }
  if (found.length === 0) throw new Error('the release has no scripts/package-runner.sh: nothing to package');
  if (found.length > 1)
    throw new Error(
      `several submodules hold the Guildwise app (${found.map((f) => relative(dir, f)).join(', ')}): cannot tell which to package`,
    );
  return found[0] as string;
}
