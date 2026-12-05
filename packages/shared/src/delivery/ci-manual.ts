import { z } from 'zod';
import { isOrgManager, isProjectMember, type ProjectRole } from '../authz/index.ts';
import type { OrgRole } from '../orgs/index.ts';
import { maskSecrets } from '../platform/sanitize.ts';

/**
 * Manual CI: "Run CI now" for an environment and one card to fix a failing streak. Pure helpers shared by the server
 * (which writes the card and its comments) and the web (which shows the actions).
 */

/** Run CI now / create the fix card: the project's owner or manager, or an Owner or Admin of the organization. */
export const canRunCiManually = (role: ProjectRole, orgRole: OrgRole | null): boolean =>
  isProjectMember(role) || isOrgManager({ orgRole });

export const CI_PASSES_AGAIN = 'CI passes again';

export const CiFixSplitSchema = z.enum(['one', 'per_repo']);
export type CiFixSplit = z.infer<typeof CiFixSplitSchema>;

export const RunCiNowResponseSchema = z.object({
  checkId: z.uuid(),
  alreadyRunning: z.boolean(),
  /** The deploy commit checked. */
  commit: z.string(),
  /** True: the commit of the held deploy (what deploys on a pass). */
  heldDeploy: z.boolean(),
  targets: z.array(
    z.object({
      repoName: z.string(),
      commit: z.string(),
      shortSha: z.string(),
      state: z.enum(['started', 'joined', 'refused']),
      reason: z.string().nullable(),
    }),
  ),
  /** Repositories in the deploy without approved CI checks. */
  notChecked: z.array(z.string()),
});
export type RunCiNowResponse = z.infer<typeof RunCiNowResponseSchema>;

export const CreateCiFixCardRequestSchema = z.object({ split: CiFixSplitSchema.default('one') });
export type CreateCiFixCardRequest = z.infer<typeof CreateCiFixCardRequestSchema>;

export const CiFixCardsResponseSchema = z.object({
  /** False: the streak already had its card(s); nothing was created. */
  created: z.boolean(),
  cards: z.array(z.object({ id: z.uuid(), ref: z.string(), repoName: z.string().nullable() })),
});
export type CiFixCardsResponse = z.infer<typeof CiFixCardsResponseSchema>;

/** Beside EnvironmentStatusDto.ci, which is null when no deploy is held. */
export const EnvCiManualDtoSchema = z.object({
  requiresCi: z.boolean(),
  canRunCi: z.boolean(),
  manualCheck: z
    .object({
      checkId: z.uuid(),
      by: z.string(),
      at: z.string(),
      settled: z.boolean(),
      verdict: z.enum(['passed', 'failed', 'error']).nullable(),
    })
    .nullable(),
  streak: z.object({ id: z.uuid(), since: z.string() }).nullable(),
  fixCards: z.array(
    z.object({
      id: z.uuid(),
      ref: z.string(),
      title: z.string(),
      status: z.string(),
      repoName: z.string().nullable(),
    }),
  ),
});
export type EnvCiManualDto = z.infer<typeof EnvCiManualDtoSchema>;

export interface CiFailureJob {
  name: string;
  status: string;
  durationMs: number | null;
  summary: string;
  failedStep: { index: number; name: string } | null;
  logTail: string[];
}

export interface CiFailureRepo {
  repoId: string;
  repoName: string;
  commit: string;
  shortSha: string;
  resultLink: string;
  /** The run could not run at all. */
  error: string | null;
  /** Every job of the run (failing and passing). */
  jobs: CiFailureJob[];
}

/** The facts one fix card or comment is written from: failing repositories only, deployed repository first. */
export interface CiFailureFacts {
  projectKey: string;
  env: string;
  envLabel: string;
  workingBranch: string | null;
  since: string | null;
  repos: CiFailureRepo[];
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const EXCERPT_LINES = 40;
const EXCERPT_CHARS = 4000;
const CONTEXT_CHARS = 20_000;
const TITLE_CHARS = 300;
const FAILING_JOB = new Set(['failed', 'timed_out', 'error']);

/** A log excerpt for a card: ANSI stripped, every line masked, the last 40 lines, at most 4000 characters. */
export function ciExcerpt(logTail: string[]): string {
  const lines = logTail.map((l) => maskSecrets(String(l).replace(ANSI, ''))).slice(-EXCERPT_LINES);
  let text = lines.join('\n');
  if (text.length > EXCERPT_CHARS) text = text.slice(text.length - EXCERPT_CHARS);
  return text;
}

/** A fenced block whose fence is longer than any run of backticks inside. */
function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

const listNames = (names: string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

const failingJobs = (r: CiFailureRepo) => r.jobs.filter((j) => FAILING_JOB.has(j.status));

function pick(f: CiFailureFacts, only?: string): CiFailureRepo[] {
  return only ? f.repos.filter((r) => r.repoId === only) : f.repos;
}

function cardTitle(repos: CiFailureRepo[]): string {
  if (repos.length === 1) {
    const r = repos[0] as CiFailureRepo;
    return `Fix failing CI: ${r.repoName} (${r.shortSha})`.slice(0, TITLE_CHARS);
  }
  const names = repos.map((r) => r.repoName);
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
  return `Fix failing CI: ${shown}${more}`.slice(0, TITLE_CHARS);
}

const seconds = (ms: number | null) => (ms ? ` (${Math.round(ms / 1000)} s)` : '');

/** The markdown of one repository's failures (jobs, failing steps, durations, links and masked excerpts). */
function repoSection(r: CiFailureRepo, budget: number): string {
  const out: string[] = [`### ${r.repoName} on ${r.shortSha}`];
  if (r.error) out.push('', `CI could not run: ${maskSecrets(r.error)}`);
  const failing = failingJobs(r);
  let used = out.join('\n').length;
  let left = failing.length;
  for (const j of failing) {
    const part: string[] = [
      '',
      `**Job ${maskSecrets(j.name)}** (${j.status})${seconds(j.durationMs)}: ${maskSecrets(j.summary || j.status)}`,
    ];
    if (j.failedStep)
      part.push(`Failing step: step ${j.failedStep.index + 1} '${maskSecrets(j.failedStep.name)}'`);
    part.push(`[Full results](${r.resultLink})`);
    const excerpt = ciExcerpt(j.logTail);
    if (excerpt) part.push(fenced(excerpt));
    const text = part.join('\n');
    if (used + text.length > budget) break;
    out.push(text);
    used += text.length + 1;
    left--;
  }
  if (left > 0)
    out.push(
      '',
      `${left} more failing job${left === 1 ? '' : 's'}: see the [full results](${r.resultLink}).`,
    );
  if (!failing.length && !r.error) out.push('', `[Full results](${r.resultLink})`);
  const passed = r.jobs.filter((j) => j.status === 'passed').map((j) => maskSecrets(j.name));
  if (passed.length) out.push('', `Passed: ${passed.join(', ')}`);
  return out.join('\n');
}

function failureSections(repos: CiFailureRepo[], budget: number): string {
  const parts: string[] = [];
  let left = budget;
  for (const r of repos) {
    const s = repoSection(r, Math.max(500, left));
    parts.push(s);
    left -= s.length + 2;
  }
  return parts.join('\n\n');
}

/** The draft of one fix card (or of one per repository, with `only`). Pure and deterministic. */
export function ciFixCardDraft(
  f: CiFailureFacts,
  only?: string,
): {
  title: string;
  fields: {
    context: string;
    requirements: string;
    acceptanceCriteria: string[];
    constraints: string;
    testPlan: string;
  };
} {
  const repos = pick(f, only);
  const names = repos.map((r) => r.repoName);
  const head = `CI fails for ${f.envLabel}, so deploys to it are blocked.${f.since ? ` Failing since ${f.since}.` : ''}`;
  let context = `${head}\n\n${failureSections(repos, CONTEXT_CHARS - head.length - 2)}`;
  if (context.length > CONTEXT_CHARS) context = `${context.slice(0, CONTEXT_CHARS - 1)}…`;
  const branch = f.workingBranch ? ` (${f.workingBranch})` : '';
  const acceptanceCriteria = [`CI passes for ${listNames(names)} on the working branch`];
  for (const r of repos)
    for (const j of failingJobs(r))
      acceptanceCriteria.push(`${r.repoName}: job ${maskSecrets(j.name)} passes`);
  return {
    title: cardTitle(repos),
    fields: {
      context,
      requirements: `Make the CI checks pass for ${listNames(names)} on the working branch${branch}. Fix the cause in the code, tests or build; do not remove or weaken the approved CI checks (a change to them needs the Owner's approval again).`,
      acceptanceCriteria,
      constraints: `Card work and merges continue while ${f.envLabel} is blocked. When this card has merged, press Run CI now on the ${f.envLabel} card (or wait for the next automatic check).`,
      testPlan: "Run the failing jobs' steps locally (see the CI checks on the Environments page).",
    },
  };
}

/**
 * The comment a later manual run adds to a fix card. A per-repository card only gets its own repository; if that one
 * passes now, it says so and names the cards that track the rest.
 */
export function ciFailureComment(
  f: CiFailureFacts,
  opts: {
    only?: string | undefined;
    repoName?: string | undefined;
    by: string;
    at: string;
    otherRefs?: string[];
  },
): string {
  const repos = pick(f, opts.only);
  const head = `Run CI now by ${opts.by} on ${opts.at}: still failing.`;
  if (opts.only && !repos.length) {
    const others = opts.otherRefs?.length
      ? `; the remaining failures are tracked on ${opts.otherRefs.join(', ')}`
      : '';
    return `Run CI now by ${opts.by} on ${opts.at}: ${opts.repoName ?? 'this repository'} passes now${others}.`;
  }
  return `${head}\n\n${failureSections(repos, CONTEXT_CHARS - head.length - 2)}`.slice(0, CONTEXT_CHARS);
}

/** The close note of the Desk item: exactly "CI passes again" with no fix card, else it names the card(s). */
export function ciPassesAgainNote(fixRefs: string[]): string {
  if (!fixRefs.length) return CI_PASSES_AGAIN;
  return `${CI_PASSES_AGAIN}. Fix card${fixRefs.length > 1 ? 's' : ''}: ${fixRefs.join(', ')}.`;
}
