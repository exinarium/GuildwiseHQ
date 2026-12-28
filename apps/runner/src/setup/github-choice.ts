import { GITHUB_LIMIT_LABELS, GITHUB_LIMIT_MODES, GITHUB_ACCESS_WORDS as W } from '@aom/shared';
import { touchRecheck } from '../forge/connect.ts';
import {
  type AccessStore,
  applyAccessChange,
  fileAccessStore,
  type HostAccess,
  type LimitMode,
  normHost,
  type RepoLimit,
} from '../forge/github-access.ts';
import { CONNECT_STEP } from './connect-terminal.ts';
import type { Prompter } from './prompt.ts';

/**
 * After a GitHub sign-in in the terminal (`connect github --terminal`, which the installer runs too): the two questions
 * of the web card, "Where may the team work?" and "Create new repositories in", as short numbered choices. Only an
 * answer to both is stored, in one change, which confirms the record. Any skip, an empty answer, too many unknown
 * answers or no keyboard writes nothing: the record keeps what it holds (after a new sign-in the safe default), and one
 * line says where to choose later.
 */

export interface GitHubChoiceDeps {
  host: string;
  store: AccessStore;
  prompter: Pick<Prompter, 'text'>;
  out(line: string): void;
  /** A keyboard is there to answer; false: nothing is asked. */
  interactive: boolean;
  /** The repositories the sign-in can see, owner/name (for "Repositories I choose"). */
  listRepos(): Promise<string[]>;
  /** Tells a running runner to report the new record. */
  touch(): void;
}

/** answered: stored and confirmed; later: nothing stored; none: nothing to ask (no record, not connected, confirmed). */
export type GitHubChoiceResult = 'answered' | 'later' | 'none';

/** Unknown answers before a question counts as "decide later". */
export const MAX_WRONG = 3;

const STEP = CONNECT_STEP.github;
const INDENT = '    ';

const isConfirmed = (h: HostAccess | undefined): boolean => h?.confirmed === true;

function hostEntry(store: AccessStore, host: string): HostAccess | undefined {
  const r = store.read();
  return r.kind === 'ok' ? r.access.hosts[normHost(host)] : undefined;
}

/** "1 or 2", "1, 2 or 3": the numbers a prompt offers. */
export function numbersPhrase(n: number): string {
  const all = Array.from({ length: n }, (_, i) => String(i + 1));
  if (all.length <= 1) return all.join('');
  return `${all.slice(0, -1).join(', ')} or ${all.at(-1)}`;
}

/** The lines of "Where may the team work?". */
export function limitQuestionLines(): string[] {
  return [
    W.question,
    `${INDENT}${W.subline}`,
    ...GITHUB_LIMIT_MODES.map(
      (m, i) =>
        `${INDENT}${i + 1}) ${GITHUB_LIMIT_LABELS[m]}${m === 'created' ? ` (${W.recommended})` : ''}. ${W.limitLines[m]}`,
    ),
    `${INDENT}${GITHUB_LIMIT_MODES.length + 1}) ${W.decideLater}`,
  ];
}

/** The lines of "Create new repositories in": the first owner is the personal account. */
export function ownerQuestionLines(owners: readonly string[]): string[] {
  return [
    W.ownerQuestion,
    `${INDENT}${W.ownerHint}`,
    ...owners.map((o, i) => `${INDENT}${i + 1}) ${o} (${i === 0 ? W.personal : W.organization})`),
    `${INDENT}${owners.length + 1}) ${W.decideLater}`,
  ];
}

/** What the limit lets the team reach, for "for now: …". */
function limitNow(limit: RepoLimit): string {
  if (limit.mode === 'chosen') return `${limit.repos.length} repositories you chose`;
  if (limit.mode === 'all') return 'all your repositories';
  return 'only repositories Guildwise creates';
}

/** Where the team works, for the done line. */
function limitWhere(limit: RepoLimit): string {
  if (limit.mode === 'chosen') return `in ${limit.repos.length} repositories you chose`;
  if (limit.mode === 'all') return 'in all your repositories';
  return 'only in repositories Guildwise creates';
}

/** The one line after a skip: where to choose later and what holds for now. */
export function laterLine(h: HostAccess): string {
  const owner = h.defaultOwner ? `; new repositories go to ${h.defaultOwner}` : '';
  return `${STEP} … ${W.notConfirmed} later in ${W.settingsPlace} (for now: ${limitNow(h.limit)}${owner})`;
}

/** The line after both answers were stored. */
export function doneLine(h: HostAccess): string {
  const owner = h.defaultOwner ? `; new repositories go to ${h.defaultOwner}` : '';
  return `${STEP} … the team works ${limitWhere(h.limit)}${owner} (change it in ${W.settingsPlace})`;
}

/**
 * Asks one numbered question: the chosen index (0-based) among `count` choices, or null for "decide later" (Enter, the
 * last number, or `MAX_WRONG` unknown answers).
 */
async function askNumber(p: Pick<Prompter, 'text'>, count: number): Promise<number | null> {
  const question = `Type ${numbersPhrase(count + 1)} (Enter: decide later):`;
  for (let wrong = 0; wrong < MAX_WRONG; wrong += 1) {
    const a = (await p.text(question)).trim();
    if (a === '') return null;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= count + 1) return n === count + 1 ? null : n - 1;
  }
  return null;
}

/** "Repositories I choose": the numbers of the listed repositories, or null for later. */
async function askRepos(d: GitHubChoiceDeps): Promise<string[] | null> {
  let repos: string[];
  try {
    repos = await d.listRepos();
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).split('\n')[0]?.trim() || 'unknown error';
    d.out(`${INDENT}Could not list your repositories (${why}). Choose them in ${W.settingsPlace}.`);
    return null;
  }
  if (repos.length === 0) {
    d.out(`${INDENT}Could not list your repositories (none found). Choose them in ${W.settingsPlace}.`);
    return null;
  }
  repos.forEach((r, i) => {
    d.out(`${INDENT}${i + 1}) ${r}`);
  });
  for (let wrong = 0; wrong < MAX_WRONG; wrong += 1) {
    const a = (
      await d.prompter.text(
        'Type the numbers of the repositories, separated by spaces (Enter: decide later):',
      )
    ).trim();
    if (a === '') return null;
    const parts = a.split(/[\s,]+/).filter(Boolean);
    const nums = parts.map(Number);
    if (nums.every((n) => Number.isInteger(n) && n >= 1 && n <= repos.length))
      return [...new Set(nums)].map((n) => repos[n - 1] as string);
  }
  return null;
}

/** The questions themselves: the change to store, or null when any of them was left for later. */
async function askBoth(
  d: GitHubChoiceDeps,
  h: HostAccess,
): Promise<{ limit: { mode: LimitMode; repos: string[] }; defaultOwner: string } | null> {
  for (const l of limitQuestionLines()) d.out(l);
  const li = await askNumber(d.prompter, GITHUB_LIMIT_MODES.length);
  if (li === null) return null;
  const mode = GITHUB_LIMIT_MODES[li] as LimitMode;
  let repos: string[] = [];
  if (mode === 'chosen') {
    const picked = await askRepos(d);
    if (!picked) return null;
    repos = picked;
  }
  const owners = h.owners?.length ? h.owners : h.account ? [h.account.login] : [];
  if (owners.length === 0) return null;
  for (const l of ownerQuestionLines(owners)) d.out(l);
  const oi = await askNumber(d.prompter, owners.length);
  if (oi === null) return null;
  return { limit: { mode, repos }, defaultOwner: owners[oi] as string };
}

/**
 * Asks both questions after a sign-in (`fresh`) or when already signed in. Already signed in with a confirmed choice:
 * nothing is asked. A new sign-in always asks.
 */
export async function askGitHubAccess(d: GitHubChoiceDeps, fresh: boolean): Promise<GitHubChoiceResult> {
  const h = hostEntry(d.store, d.host);
  if (!h?.connected) return 'none';
  if (!fresh && isConfirmed(h)) return 'none';
  const change = d.interactive ? await askBoth(d, h) : null;
  if (change) {
    const res = applyAccessChange(d.store, d.host, change);
    if (res.ok && isConfirmed(res.entry)) {
      d.touch();
      d.out(doneLine(res.entry));
      return 'answered';
    }
    const why = res.ok ? 'the choice was not confirmed.' : res.error;
    d.out(`${STEP} … not saved: ${why} Choose it in ${W.settingsPlace}.`);
    return 'later';
  }
  // nothing stored: say where to choose, unless the earlier confirmed choice still stands
  const now = hostEntry(d.store, d.host);
  if (now && !isConfirmed(now)) d.out(laterLine(now));
  return 'later';
}

/** The wiring of `connect github --terminal`: the record in the data folder, and a recheck for a running runner. */
export function githubAfterSignIn(
  w: {
    dataDir: string;
    secretsDir: string;
    host: string;
    prompter: Pick<Prompter, 'text'>;
    out(line: string): void;
    interactive: boolean;
    listRepos(): Promise<string[]>;
  },
  fresh: boolean,
): Promise<GitHubChoiceResult> {
  return askGitHubAccess(
    {
      host: w.host,
      store: fileAccessStore(w.dataDir),
      prompter: w.prompter,
      out: w.out,
      interactive: w.interactive,
      listRepos: w.listRepos,
      touch: () => touchRecheck(w.secretsDir),
    },
    fresh,
  );
}
