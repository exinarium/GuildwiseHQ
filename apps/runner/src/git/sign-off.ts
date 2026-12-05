import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { SignOffDetection } from './dco.ts';
import { casUpdateRef, git } from './git.ts';

/**
 * "Sign off commits (DCO)": one rule, in this file.
 *
 * The setting in effect for a repository (the project value, or the repository's override; `signOffFor` reads it from the
 * plan every payload carries) on → every commit the runner or an agent makes there ends with
 * `Signed-off-by: <name> <email>` of the commit identity (the author). Off → each path keeps what it did before the
 * setting existed: the release paths use the explicit request or `detectSignOff` (dco.ts), the submodule pin always
 * signs, and everything else adds nothing. The setting never turns a sign-off off. `signOffDecision` is the one place
 * where the two meet.
 *
 * Agents run git themselves, and no hook can guarantee a trailer (`--no-verify`, `commit-tree`, `core.hooksPath`), so
 * the runner signs their commits itself, with no agent running: `sealBranch` at a handoff and at the end of a shift.
 */

export interface SignOffIdentity {
  name: string;
  email: string;
}

export const signOffLine = (id: SignOffIdentity): string => `Signed-off-by: ${id.name} <${id.email}>`;

/** The message with the trailer added, unless an identical line is already there. Pure. */
export function addSignOff(message: string, id: SignOffIdentity): string {
  const line = signOffLine(id);
  const body = message.replace(/\s+$/, '');
  const lines = body.split('\n');
  if (lines.some((l) => l.trimEnd() === line)) return message;
  if (body === '') return `${line}\n`;
  const paragraphs = body.split(/\n\s*\n/);
  const last = paragraphs.at(-1) ?? '';
  const trailerBlock = paragraphs.length > 1 && last.split('\n').every((l) => /^[A-Za-z0-9-]+: /.test(l));
  return `${body}${trailerBlock ? '\n' : '\n\n'}${line}\n`;
}

/**
 * Whether a commit carries a Signed-off-by. The setting in effect wins when it is on. When it is off, the path keeps
 * today's rule: `legacy` (release paths: an explicit request, else `detectSignOff`) or nothing.
 */
export async function signOffDecision(
  setting: boolean,
  legacy?: () => Promise<SignOffDetection>,
): Promise<SignOffDetection> {
  if (setting) return { required: true, reason: 'Sign off commits setting' };
  return legacy ? legacy() : { required: false };
}

const SHA = /^[0-9a-f]{40,64}$/;

interface ParsedCommit {
  tree: string;
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
  encoding?: string;
  message: string;
}

const IDENT = /^(.*) <([^>]*)> (\d+ [+-]\d{4})$/;

function parseCommit(raw: string): ParsedCommit | null {
  const at = raw.indexOf('\n\n');
  const head = (at < 0 ? raw : raw.slice(0, at)).split('\n');
  const message = at < 0 ? '' : raw.slice(at + 2);
  let tree = '';
  let author: ParsedCommit['author'] | null = null;
  let committer: ParsedCommit['committer'] | null = null;
  let encoding: string | undefined;
  for (const l of head) {
    if (l.startsWith('tree ')) tree = l.slice(5);
    else if (l.startsWith('author ') || l.startsWith('committer ')) {
      const m = IDENT.exec(l.slice(l.indexOf(' ') + 1));
      if (!m) return null;
      const v = { name: m[1] ?? '', email: m[2] ?? '', date: m[3] ?? '' };
      if (l.startsWith('author ')) author = v;
      else committer = v;
    } else if (l.startsWith('encoding ')) encoding = l.slice(9);
  }
  if (!SHA.test(tree) || !author || !committer) return null;
  return { tree, author, committer, ...(encoding ? { encoding } : {}), message };
}

/**
 * Rewrites the commits reachable from `tip` but not from `exclude` (rev-list arguments after `--not`) whose message lacks
 * the line: same tree, same author and committer (names, e-mails, dates), parents mapped, message `addSignOff(...)`.
 * Merge commits included. Objects only: no ref is moved. Returns the new tip (equal to `tip` when nothing lacked the
 * line) and the number of commits made. A GPG signature of a rewritten commit is dropped (the new commit is not signed).
 */
export async function signOffRange(
  repo: string,
  o: { tip: string; exclude: string[]; id: SignOffIdentity },
): Promise<{ tip: string; rewritten: number }> {
  const list = await git(repo, [
    'rev-list',
    '--reverse',
    '--topo-order',
    '--parents',
    o.tip,
    ...(o.exclude.length ? ['--not', ...o.exclude] : []),
  ]);
  if (list.exitCode !== 0) throw new Error(`could not list the commits to sign off: ${list.stderr.trim()}`);
  const dir = await mkdtemp(join(tmpdir(), 'signoff-'));
  const map = new Map<string, string>();
  let rewritten = 0;
  try {
    for (const row of list.stdout.split('\n').filter(Boolean)) {
      const [sha, ...parents] = row.split(' ') as [string, ...string[]];
      const mapped = parents.map((p) => map.get(p) ?? p);
      const raw = await git(repo, ['cat-file', 'commit', sha], { keepFinalNewline: true });
      if (raw.exitCode !== 0) throw new Error(`could not read commit ${sha}: ${raw.stderr.trim()}`);
      const c = parseCommit(raw.stdout);
      if (!c) throw new Error(`could not read the author of commit ${sha}`);
      const message = addSignOff(c.message, o.id);
      const moved = mapped.some((p, i) => p !== parents[i]);
      if (message === c.message && !moved) continue;
      const file = join(dir, `${sha}.msg`);
      await writeFile(file, message, 'utf8');
      const made = await git(
        repo,
        [
          '-c',
          'commit.gpgsign=false',
          ...(c.encoding ? ['-c', `i18n.commitEncoding=${c.encoding}`] : []),
          'commit-tree',
          c.tree,
          ...mapped.flatMap((p) => ['-p', p]),
          '-F',
          file,
        ],
        {
          env: {
            GIT_AUTHOR_NAME: c.author.name,
            GIT_AUTHOR_EMAIL: c.author.email,
            GIT_AUTHOR_DATE: c.author.date,
            GIT_COMMITTER_NAME: c.committer.name,
            GIT_COMMITTER_EMAIL: c.committer.email,
            GIT_COMMITTER_DATE: c.committer.date,
          },
        },
      );
      const next = made.stdout.trim();
      if (made.exitCode !== 0 || !SHA.test(next))
        throw new Error(`could not sign off commit ${sha}: ${(made.stderr || made.stdout).trim()}`);
      map.set(sha, next);
      if (message !== c.message) rewritten++;
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { tip: map.get(o.tip) ?? o.tip, rewritten };
}

async function inProgress(worktree: string): Promise<boolean> {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const p = (await git(worktree, ['rev-parse', '--git-path', name])).stdout.trim();
    if (!p) continue;
    if (existsSync(isAbsolute(p) ? p : join(worktree, p))) return true;
  }
  return false;
}

/**
 * In a card worktree: signs the commits of the branch that are not on origin and not on the base branch (never one that
 * is already pushed), then moves the branch with a compare-and-swap `update-ref`. The trees are identical, so the index
 * and the working tree stay as they are. Skipped while a merge, rebase or cherry-pick is in progress, and when the
 * branch moved meanwhile (the next seal catches it).
 */
export async function sealBranch(
  worktree: string,
  /** `cardRef`: the card whose branch this is; the move is then recorded so the guard can accept it. */
  o: { branch: string; base: string; id: SignOffIdentity; cardRef?: string },
): Promise<{ rewritten: number; skipped?: 'in_progress' | 'cas' }> {
  if (await inProgress(worktree)) return { rewritten: 0, skipped: 'in_progress' };
  const ref = `refs/heads/${o.branch}`;
  const old = (await git(worktree, ['rev-parse', '--verify', '-q', ref])).stdout.trim();
  if (!SHA.test(old)) return { rewritten: 0 };
  const exclude = ['--remotes=origin'];
  const base = (await git(worktree, ['rev-parse', '--verify', '-q', `refs/heads/${o.base}`])).stdout.trim();
  if (SHA.test(base)) exclude.push(`refs/heads/${o.base}`);
  const r = await signOffRange(worktree, { tip: old, exclude, id: o.id });
  if (r.tip === old) return { rewritten: 0 };
  const moved = await casUpdateRef(
    worktree,
    ref,
    r.tip,
    old,
    'sign off commits',
    o.cardRef ? { cardRef: o.cardRef, kind: 'sign-off' } : undefined,
  );
  if (moved.exitCode !== 0) return { rewritten: 0, skipped: 'cas' };
  return { rewritten: r.rewritten };
}
