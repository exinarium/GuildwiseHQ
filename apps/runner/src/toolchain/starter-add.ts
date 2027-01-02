/**
 * Adding a catalogue starter to a repository that already exists (`aom starter add`, docs/STACK-CATALOGUE.md). Only
 * starters whose catalogue entry sets `addLater` may be added. The create commands never run in the repository: the
 * starter is created in a runner-owned staging folder exactly as for a new project, and the files a new project would
 * commit are then copied in. Nothing that exists is changed; the `personal` folders (game/) are never written; any
 * failure after the first write puts the repository back as it was.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
  symlinkSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';
import { addableStarter, fillStep, type Starter } from '@aom/shared';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import { commitEnv } from '../git/identity.ts';

export interface AddStarterDeps {
  /** Creates the starter in `parent/name` (production: the same boxed create a new project uses). */
  create(starter: Starter, parent: string, name: string): Promise<string>;
  /** Runner-owned folder for the staging copy, outside every sandbox. */
  stageRoot: string;
  identity: { name: string; email: string };
  /** The starters a folder is identified as. */
  identify(folder: string): string[];
  log?(line: string): void;
  /** Test hook: called before each repository write, the git add and the commit included. */
  beforeWrite?(what: string): void;
}

export type AddStarterResult =
  | { status: 'added'; sha: string; added: string[]; kept: string[]; identical: string[] }
  | { status: 'present'; sha: string | null }
  | { status: 'refused'; reason: 'not_allowed' | 'dirty' | 'busy'; message: string }
  | { status: 'conflict'; paths: string[]; message: string }
  | { status: 'failed'; message: string };

export const STARTER_TRAILER = 'Starter';
/** The IPC method of `aom starter add`; its only parameter is `starter`. */
export const STARTER_ADD_RPC = 'starter.add';
/** What a starter name may look like before the catalogue decides. */
export const STARTER_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

interface GitOut {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function git(
  cwd: string,
  args: string[],
  opts: { input?: string; env?: Record<string, string> } = {},
): Promise<GitOut> {
  const r = await execa('git', hardenedGitArgs(args), {
    cwd,
    reject: false,
    timeout: 120_000,
    encoding: 'utf8',
    stripFinalNewline: false,
    ...(opts.input !== undefined ? { input: opts.input } : { stdin: 'ignore' as const }),
    env: { ...process.env, ...GIT_HARDEN_ENV, ...(opts.env ?? {}) },
  });
  return { exitCode: r.exitCode ?? 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

const nulList = (s: string): string[] => s.split('\0').filter(Boolean);
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/** sha256 of every entry under the personal folders (links recorded as links, never followed). */
export function fingerprint(repo: string, folders: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string, rel: string) => {
    const st = lstatOrNull(abs);
    if (!st) return;
    if (st.isSymbolicLink()) out.set(rel, `link:${sha256(Buffer.from(readlinkSafe(abs)))}`);
    else if (st.isDirectory()) for (const e of readdirSync(abs).sort()) walk(join(abs, e), `${rel}/${e}`);
    else if (st.isFile()) out.set(rel, `${st.mode & 0o111 ? 'x' : '-'}:${sha256(readFileSync(abs))}`);
    else out.set(rel, 'other');
  };
  for (const f of folders) walk(join(repo, f), f);
  return out;
}

function readlinkSafe(p: string): string {
  try {
    return readlinkSync(p);
  } catch {
    return '?';
  }
}

const sameMap = (a: Map<string, string>, b: Map<string, string>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const underPersonal = (p: string, personal: readonly string[]): boolean =>
  personal.includes(p.split('/')[0] as string);

type Verdict = 'add' | 'identical' | 'kept' | 'conflict';

/**
 * A link the starter's own tools leave (Capacitor's iOS package links into node_modules) is copied as a link, as a new
 * project commits it, only when its target is relative and stays inside the repository, outside `.git`.
 */
export function linkTargetOk(rel: string, target: string): boolean {
  if (!target || target.includes('\0') || posix.isAbsolute(target) || target.includes('\\')) return false;
  const to = posix.normalize(posix.join(posix.dirname(rel), target));
  return to !== '..' && !to.startsWith('../') && to.split('/')[0] !== '.git';
}

/** What adding `rel` (with these bytes, or as a link to `link`) does to the repository. */
function verdict(
  repo: string,
  rel: string,
  bytes: Uint8Array | null,
  keepExisting: readonly string[],
  link?: string,
): Verdict {
  const parts = rel.split('/');
  let cur = repo;
  for (const seg of parts.slice(0, -1)) {
    cur = join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) return 'add';
    if (st.isSymbolicLink() || !st.isDirectory()) return 'conflict';
  }
  const st = lstatOrNull(join(repo, rel));
  if (!st) return 'add';
  if (link !== undefined) {
    if (st.isSymbolicLink() && readlinkSafe(join(repo, rel)) === link) return 'identical';
  } else if (st.isFile() && bytes && Buffer.from(bytes).equals(readFileSync(join(repo, rel))))
    return 'identical';
  if (keepExisting.includes(rel)) return 'kept';
  return 'conflict';
}

/** The commit message: made by code only; names the starter, lists what was added by group. */
export function starterCommitMessage(
  id: string,
  added: readonly string[],
  kept: readonly string[],
  personal: readonly string[],
): string {
  const groups = new Map<string, number>();
  const top: string[] = [];
  for (const p of [...added].sort()) {
    const i = p.indexOf('/');
    if (i < 0) top.push(p);
    else {
      const g = p.slice(0, i + 1);
      groups.set(g, (groups.get(g) ?? 0) + 1);
    }
  }
  const lines: string[] = [];
  for (const [g, n] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const only = added.find((p) => p.startsWith(g));
    lines.push(n === 1 && only ? `- ${only}` : `- ${g} (${n} files)`);
  }
  if (top.length) lines.push(`- ${top.join(', ')}`);
  const folders = personal.map((f) => `${f}/`).join(', ');
  return [
    `Add the ${id} app shell beside ${folders}`,
    '',
    `Added (${added.length} file${added.length === 1 ? '' : 's'}):`,
    ...lines,
    ...(kept.length ? [`Kept as it was: ${[...kept].sort().join(', ')}`] : []),
    `${folders} ${personal.length === 1 ? 'is' : 'are'} unchanged.`,
    '',
    `${STARTER_TRAILER}: ${id}`,
    '',
  ].join('\n');
}

function conflictMessage(id: string, paths: readonly string[], ignored: ReadonlySet<string>): string {
  const shown = paths
    .slice(0, 200)
    .map((p) => `  ${p}${ignored.has(p) ? ' (your .gitignore ignores it)' : ''}`);
  const more = paths.length > 200 ? [`  … and ${paths.length - 200} more`] : [];
  return [
    `${id} was not added: ${paths.length} of its files are already in the repository with other content. Nothing was changed.`,
    ...shown,
    ...more,
  ].join('\n');
}

/** Adds the starter to `repo` (the worktree root). `name` fills `{name}`, as for a new project. */
export async function addStarterToRepo(
  starterId: string,
  repo: string,
  name: string,
  deps: AddStarterDeps,
): Promise<AddStarterResult> {
  // 1. catalogue
  const found = addableStarter(starterId);
  if ('refused' in found) return { status: 'refused', reason: 'not_allowed', message: found.refused };
  const starter = found;
  const { personal, keepExisting } = starter.addLater as { personal: string[]; keepExisting: string[] };

  // 2. repository state
  const top = await git(repo, ['rev-parse', '--show-toplevel', '--git-dir']);
  const [topLevel, gitDirRel] = top.stdout.split('\n');
  if (top.exitCode !== 0 || !topLevel || resolve(topLevel) !== realpathSync(repo))
    return { status: 'failed', message: `${repo} is not the root of a git checkout` };
  const gitDir = resolve(repo, gitDirRel ?? '.git');
  const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].find((f) =>
    lstatOrNull(join(gitDir, f)),
  );
  const branch = await git(repo, ['symbolic-ref', '-q', 'HEAD']);
  const status = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (busy || branch.exitCode !== 0 || status.exitCode !== 0 || status.stdout !== '')
    return {
      status: 'refused',
      reason: 'dirty',
      message: busy
        ? 'A merge, rebase, cherry-pick or revert is in progress: finish it first; nothing was changed.'
        : branch.exitCode !== 0
          ? 'HEAD is not on a branch: check out the card branch first; nothing was changed.'
          : 'Commit or remove your changes first; nothing was changed.',
    };
  const head = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
  const oldHead = head.exitCode === 0 ? head.stdout.trim() : null;

  // 3. already present
  if (oldHead) {
    const prior = await git(repo, [
      'log',
      '-1',
      '--format=%H',
      '--fixed-strings',
      `--grep=${STARTER_TRAILER}: ${starter.id}`,
      'HEAD',
    ]);
    if (prior.exitCode === 0 && prior.stdout.trim()) return { status: 'present', sha: prior.stdout.trim() };
  }
  if (deps.identify(repo).includes(starter.id)) return { status: 'present', sha: null };

  // 4. personal folders fingerprint
  const before = fingerprint(repo, personal);

  // 5. cheap pre-check of the write steps, nothing run yet
  const pre: string[] = [];
  for (const raw of starter.create.steps) {
    const step = fillStep(raw, { name });
    if (step.kind !== 'write' || underPersonal(step.path, personal)) continue;
    if (verdict(repo, step.path, Buffer.from(step.text), keepExisting) === 'conflict') pre.push(step.path);
  }
  if (pre.length) {
    const paths = [...new Set(pre)].sort();
    return { status: 'conflict', paths, message: conflictMessage(starter.id, paths, new Set()) };
  }

  // 6. stage
  mkdirSync(deps.stageRoot, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(deps.stageRoot, `${starter.id}-`));
  try {
    let project: string;
    try {
      deps.log?.(`creating ${starter.id} in a staging folder`);
      project = await deps.create(starter, stage, name);
    } catch (e) {
      return {
        status: 'failed',
        message: `${starter.id} could not be created; nothing was changed.\n${(e as Error).message}`,
      };
    }

    // 7. the files a new project would commit
    if (!lstatOrNull(join(project, '.git'))) await git(project, ['init', '-q']);
    const listed = await git(project, ['ls-files', '-z', '--others', '--exclude-standard']);
    if (listed.exitCode !== 0)
      return { status: 'failed', message: `listing the starter files failed: ${listed.stderr}` };
    const files = nulList(listed.stdout)
      .filter((p) => !underPersonal(p, personal))
      .sort();
    const linkOf = new Map<string, string>();
    for (const p of files) {
      const st = lstatOrNull(join(project, p));
      if (st?.isSymbolicLink()) {
        const target = readlinkSafe(join(project, p));
        if (!linkTargetOk(p, target))
          return {
            status: 'failed',
            message: `${starter.id}: ${p} is a link that leaves the project (${target}); nothing was changed.`,
          };
        linkOf.set(p, target);
      } else if (!st?.isFile())
        return {
          status: 'failed',
          message: `${starter.id}: ${p} is not a regular file; nothing was changed.`,
        };
    }

    // 8. conflict check
    const add: string[] = [];
    const kept: string[] = [];
    const identical: string[] = [];
    const conflicts: string[] = [];
    const bytesOf = new Map<string, Buffer>();
    for (const p of files) {
      const link = linkOf.get(p);
      const bytes = link === undefined ? readFileSync(join(project, p)) : null;
      if (bytes) bytesOf.set(p, bytes);
      const v = verdict(repo, p, bytes, keepExisting, link);
      if (v === 'add') add.push(p);
      else if (v === 'identical') identical.push(p);
      else if (v === 'kept') kept.push(p);
      else conflicts.push(p);
    }
    const ignored = new Set<string>();
    if (add.length) {
      const ci = await git(repo, ['check-ignore', '--no-index', '-z', '--stdin'], {
        input: `${add.join('\0')}\0`,
      });
      for (const p of nulList(ci.stdout)) ignored.add(p);
    }
    conflicts.push(...ignored);
    if (conflicts.length) {
      const paths = [...new Set(conflicts)].sort();
      return { status: 'conflict', paths, message: conflictMessage(starter.id, paths, ignored) };
    }
    if (add.length === 0) return { status: 'present', sha: null };

    // 9-11. write, add, commit; any failure is rolled back
    const journal = { files: [] as string[], dirs: [] as string[] };
    const realRepo = realpathSync(repo);
    try {
      for (const p of add) {
        deps.beforeWrite?.(`write ${p}`);
        const parts = p.split('/');
        let cur = repo;
        for (const seg of parts.slice(0, -1)) {
          cur = join(cur, seg);
          if (!lstatOrNull(cur)) {
            mkdirSync(cur);
            journal.dirs.push(cur);
          }
        }
        const parent = realpathSync(cur);
        if (parent !== realRepo && !parent.startsWith(realRepo + sep))
          throw new Error(`${p} would be written outside the repository`);
        const link = linkOf.get(p);
        if (link !== undefined) {
          symlinkSync(link, join(repo, p)); // fails when anything is already there
          journal.files.push(join(repo, p));
          continue;
        }
        const exec = (lstatSync(join(project, p)).mode & 0o111) !== 0;
        const fd = openSync(join(repo, p), 'wx', exec ? 0o755 : 0o644);
        journal.files.push(join(repo, p));
        try {
          writeSync(fd, bytesOf.get(p) as Buffer);
        } finally {
          closeSync(fd);
        }
      }
      deps.beforeWrite?.('git add');
      const added = await git(repo, ['add', '--pathspec-from-file=-', '--pathspec-file-nul', '--'], {
        input: `${add.join('\0')}\0`,
      });
      if (added.exitCode !== 0) throw new Error(`git add failed: ${added.stderr}`);
      const cached = await git(repo, ['diff', '--cached', '--name-only', '-z']);
      if (!sameList(nulList(cached.stdout), add))
        throw new Error('the staged files are not the starter files');
      const untouched = await git(repo, ['diff', '--cached', '--quiet', '--', ...personal, ...keepExisting]);
      if (untouched.exitCode !== 0) throw new Error(`${personal.join(', ')} or a kept file would change`);
      if (!sameMap(before, fingerprint(repo, personal))) throw new Error(`${personal.join(', ')} changed`);

      deps.beforeWrite?.('commit');
      const msg = starterCommitMessage(starter.id, add, kept, personal);
      const c = await git(repo, ['commit', '--no-verify', '-q', '-F', '-'], {
        input: msg,
        env: commitEnv(deps.identity),
      });
      if (c.exitCode !== 0) throw new Error(`git commit failed: ${c.stderr}`);
      const sha = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
      if (oldHead) {
        const parent = (await git(repo, ['rev-parse', 'HEAD^'])).stdout.trim();
        if (parent !== oldHead) throw new Error('the commit does not follow the previous HEAD');
      }
      const diff = oldHead
        ? await git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', oldHead, sha])
        : await git(repo, ['ls-tree', '-r', '--name-only', '-z', sha]);
      if (!sameList(nulList(diff.stdout), add))
        throw new Error('the commit holds other files than the starter files');
      if (!sameMap(before, fingerprint(repo, personal))) throw new Error(`${personal.join(', ')} changed`);
      return { status: 'added', sha, added: add, kept, identical };
    } catch (e) {
      const back = await rollback(repo, journal, oldHead);
      return {
        status: 'failed',
        message: `${starter.id} was not added: ${(e as Error).message}.${back ? ` ${back}` : ' The repository is as it was.'}`,
      };
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Removes only what the run wrote. Answers null when the repository is back as it was, else what is left. */
async function rollback(
  repo: string,
  journal: { files: string[]; dirs: string[] },
  oldHead: string | null,
): Promise<string | null> {
  const now = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
  const newHead = now.exitCode === 0 ? now.stdout.trim() : null;
  if (newHead && newHead !== oldHead) {
    if (oldHead) await git(repo, ['update-ref', '-m', 'undo starter add', 'HEAD', oldHead, newHead]);
    else {
      const ref = (await git(repo, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
      if (ref) await git(repo, ['update-ref', '-d', ref, newHead]);
    }
  }
  if (oldHead) await git(repo, ['read-tree', oldHead]);
  else await git(repo, ['read-tree', '--empty']);
  for (const f of [...journal.files].reverse()) {
    try {
      unlinkSync(f);
    } catch {
      /* already gone */
    }
  }
  for (const d of [...journal.dirs].sort((a, b) => b.length - a.length)) {
    try {
      rmdirSync(d);
    } catch {
      /* not empty or gone */
    }
  }
  const h = await git(repo, ['rev-parse', '--verify', '-q', 'HEAD']);
  const s = await git(repo, ['status', '--porcelain', '--untracked-files=all']);
  const headOk = (h.exitCode === 0 ? h.stdout.trim() : null) === oldHead;
  if (headOk && s.stdout.trim() === '') return null;
  return `The repository could not be put back: ${headOk ? '' : 'HEAD moved; '}${s.stdout.trim()}`;
}

/** `{name}` for the starter: the repository name from the normalized remote, else `app` (as the bootstrap does). */
export function starterProjectName(remote: string | null | undefined): string {
  const last = (remote ?? '').replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
  const name = last.replace(/\.git$/i, '').toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? name : 'app';
}

/**
 * The hint after the locked install that follows an added starter: the install should write only ignored folders, so
 * a worktree that is no longer clean is named (the commit stands either way).
 */
export async function afterInstallHint(repo: string, installed: boolean): Promise<string | undefined> {
  const hints: string[] = [];
  if (!installed) hints.push('The packages are not installed yet: run `aom devops install pnpm`.');
  const s = await git(repo, ['status', '--porcelain=v1', '--untracked-files=all']);
  const lines = s.stdout.split('\n').filter(Boolean);
  if (s.exitCode !== 0)
    hints.push('The state of the worktree after the install could not be read: run `git status`.');
  else if (lines.length > 0)
    hints.push(
      `The install changed ${lines.length} file${lines.length === 1 ? '' : 's'} in the worktree (${lines
        .slice(0, 5)
        .map((l) => l.slice(3))
        .join(', ')}${lines.length > 5 ? ', …' : ''}): check them with \`git status\` before you commit.`,
    );
  return hints.length ? hints.join('\n') : undefined;
}

/** What `aom starter add` prints, its exit code and the card note. */
export interface StarterAddAnswer {
  status: AddStarterResult['status'];
  exitCode: 0 | 1;
  message: string;
  note?: string;
}

/** The IPC answer for a result: always `ok:true` with the body, so the CLI can print it and return its exit code. */
export function starterAddAnswer(
  id: string,
  res: AddStarterResult,
  installHint?: string,
): { ok: true; result: StarterAddAnswer } {
  let message: string;
  let note: string | undefined;
  if (res.status === 'added') {
    message = [
      `${id} was added in commit ${res.sha.slice(0, 12)}: ${res.added.length} files.`,
      ...(res.kept.length ? [`Kept as they were: ${res.kept.join(', ')}.`] : []),
      ...(res.kept.includes('README.md') && res.added.includes('store-check/rules.json')
        ? [
            "The starter's README.md was not written: first add the store notice from store-check/rules.json (report.notice) to README.md; the check looks for it there.",
          ]
        : []),
      ...(res.identical.length
        ? [`Already there with the same content: ${res.identical.length} files.`]
        : []),
      'Nothing under game/ was changed. Follow docs/PLAYBOOK.md next.',
      'If the Android or iOS tools were not prepared for this shift, ask with `aom devops "<request>"`.',
      ...(installHint ? [installHint] : []),
    ].join('\n');
    note = `Starter ${id} added by the runner in commit ${res.sha}: ${res.added.length} files added, ${res.kept.length} kept, ${res.identical.length} already identical.`;
  } else if (res.status === 'present') {
    message = `${id} is already present${res.sha ? ` (commit ${res.sha.slice(0, 12)})` : ''}; nothing was changed.`;
    note = `Starter ${id}: already present${res.sha ? ` (commit ${res.sha})` : ''}; nothing was changed.`;
  } else if (res.status === 'conflict') {
    message = res.message;
    note = `Starter ${id} was not added: ${res.paths.length} files are in the way (${res.paths.slice(0, 10).join(', ')}${res.paths.length > 10 ? ', …' : ''}). Nothing was changed.`;
  } else message = res.message;
  const exitCode = res.status === 'added' || res.status === 'present' ? 0 : 1;
  return { ok: true, result: { status: res.status, exitCode, message, ...(note ? { note } : {}) } };
}
