import { randomUUID } from 'node:crypto';
import {
  DESK_SUBKIND,
  ENV_OPTION_DEVOPS,
  ENV_OPTION_FIXED,
  environmentProblemOf,
  failingTestLabel,
  failureKey,
  type KnownEnvFailure,
  knownFailureOf,
  knownFailuresOf,
  POST_MERGE_MESSAGE_MAX,
  PostMergeImageResultSchema,
  PostMergeSuiteResultSchema,
  streamId,
  unitSuites,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { afterCommit, type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { devopsAgentOn } from './devops.ts';
import { integrationTestsOf } from './integration-tests.ts';
import type { PostMergeRunOutcome } from './post-merge-suites.ts';
import { spawnCardEvent } from './spawn.ts';

/**
 * What a finished post-merge run turns into, per repository and suite: nothing, one Desk item for DevOps (the suite could
 * not run: an environment problem, the runner's GWP-164 split), a new bug card, or a comment on the open bug card of that
 * suite. Never more than one open card per repository and suite; known environment-only failures never open or extend
 * one; a card never closes itself.
 */

/**
 * The bug card runs the project's code workflow, entered at Build: `code-bugfix` has no finalize stage, so a fix made
 * there would never be merged into the base branch.
 */
export const POST_MERGE_BUG_WORKFLOW = 'project' as const;
/** High. */
export const POST_MERGE_BUG_PRIORITY = 3;
const CONTEXT_MAX = 20_000;
const COMMENT_MESSAGE_MAX = 600;

export interface FailingTest {
  file: string;
  name: string;
  message?: string;
}

/** One suite (or, later, one image build) to judge: generic, it never reads the unit-suite settings itself. */
export interface JudgedSuite {
  name: string;
  outcome: 'passed' | 'failed' | 'could_not_run';
  failing: FailingTest[];
  reason: string | null;
  environment: string | null;
  outputTail: string | null;
  /** The command line; null when the suite is no longer configured. */
  cmd: string[] | null;
  cwd: string | null;
  /** Absent: a unit suite. An image is judged exactly like a suite, with its own wording. */
  kind?: 'unit' | 'image';
  /** An image: the build command the runner used (no push, no tag). */
  command?: string | null;
}

/** `unit suite "x"` or `image "x"`. */
const what = (kind: 'unit' | 'image' | undefined, name: string): string =>
  kind === 'image' ? `image "${name}"` : `unit suite "${name}"`;

export interface Candidate {
  ref: string;
  title: string;
  paths: string[];
}

const sha10 = (c: string | null): string => (c ? c.slice(0, 10) : 'the branch tip');
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const label = (f: { file: string; name: string }): string =>
  f.file ? `\`${f.file}\`${f.name ? ` > ${f.name}` : ''}` : 'the suite failed without naming a test';
const cmdLine = (s: Pick<JudgedSuite, 'cmd' | 'cwd'>): string | null =>
  s.cmd && s.cmd.length > 0 ? s.cmd.join(' ') : null;
const plain = (f: FailingTest): { file: string; name: string } => ({ file: f.file, name: f.name });

/** The context of the bug card (pure; capped at 20,000 characters). */
export function postMergeBugContext(i: {
  suite: JudgedSuite;
  repoName: string;
  branch: string;
  cardRef: string | null;
  runId: string;
  workstationName: string | null;
  commit: string | null;
  green: { commit: string | null; at: string | null } | null;
  failing: FailingTest[];
  known: Array<FailingTest & { reason: string }>;
  candidates: Candidate[];
}): string {
  const build = (candidates: Candidate[], messages: number): string => {
    const head = [
      `${i.suite.kind === 'image' ? `The image "${i.suite.name}"` : `The full unit suite "${i.suite.name}"`} of ${i.repoName} fails on ${i.branch}${i.cardRef ? ` after the merge of ${i.cardRef}` : ''} (post-merge run ${i.runId.slice(0, 8)}${i.workstationName ? ` on ${i.workstationName}` : ''}).`,
      '',
    ];
    const cmd = cmdLine(i.suite);
    if (i.suite.kind === 'image' && i.suite.command) head.push(`- Build: \`${i.suite.command}\``);
    else if (cmd) head.push(`- Command: \`${cmd}\` in \`${i.suite.cwd ?? '.'}\``);
    head.push(`- Commit: ${i.commit ?? 'the branch tip'}`);
    head.push(
      i.green
        ? `- Range: ${i.green.commit ?? '?'}..${i.commit ?? 'HEAD'} (since the last green post-merge run of this ${i.suite.kind === 'image' ? 'image' : 'suite'}${i.green.at ? `, ${i.green.at.slice(0, 10)}` : ''})`
        : `- Range: no earlier green post-merge run of this ${i.suite.kind === 'image' ? 'image' : 'suite'} on ${i.branch}`,
    );
    const out = [...head, '', `## Failing tests (${i.failing.length})`];
    i.failing.slice(0, 50).forEach((f, n) => {
      out.push(`- ${label(f)}`);
      if (n < messages && f.message)
        out.push(
          '  ```',
          ...cap(f.message, POST_MERGE_MESSAGE_MAX)
            .split('\n')
            .map((l) => `  ${l}`),
          '  ```',
        );
    });
    if (i.failing.length > 50) out.push(`- +${i.failing.length - 50} more`);
    out.push('', `## Candidate causes: cards merged into ${i.branch} in this range (${candidates.length})`);
    if (candidates.length === 0) out.push('- none recorded');
    for (const c of candidates) {
      const paths = c.paths.slice(0, 30).map((p) => `\`${p}\``);
      const more = c.paths.length > 30 ? ` (+${c.paths.length - 30} more)` : '';
      out.push(
        `- ${c.ref} ${c.title}: ${c.paths.length} changed path${c.paths.length === 1 ? '' : 's'}${paths.length ? `: ${paths.join(', ')}${more}` : ''}`,
      );
    }
    if (i.known.length > 0) {
      out.push('', `## Known environment-only failures, not part of this card (${i.known.length})`);
      for (const k of i.known.slice(0, 30)) out.push(`- ${label(k)}: ${k.reason}`);
    }
    return out.join('\n');
  };
  let candidates = i.candidates.slice(0, 20);
  let messages = 20;
  let text = build(candidates, messages);
  // over the cap: the oldest candidates go first (they are newest first), then the messages after the tenth
  while (text.length > CONTEXT_MAX && candidates.length > 0) {
    candidates = candidates.slice(0, -1);
    text = build(candidates, messages);
  }
  if (text.length > CONTEXT_MAX) {
    messages = 10;
    text = build(candidates, messages);
  }
  return cap(text, CONTEXT_MAX);
}

/** The comment on the open card for a later failing run (pure). */
export function postMergeComment(i: {
  suite: string;
  kind?: 'unit' | 'image';
  branch: string;
  cardRef: string | null;
  commit: string | null;
  failing: FailingTest[];
  previous: Array<{ file: string; name: string }>;
  seen: Array<{ file: string; name: string }>;
  knownCount: number;
}): string {
  const seen = new Set(i.seen.map(failureKey));
  const now = new Set(i.failing.map(failureKey));
  const fresh = i.failing.filter((f) => !seen.has(failureKey(f)));
  const still = i.failing.filter((f) => seen.has(failureKey(f)));
  const gone = i.previous.filter((f) => !now.has(failureKey(f)));
  const list = <T extends { file: string; name: string }>(xs: T[], line: (x: T) => string[]): string[] => [
    ...xs.slice(0, 30).flatMap(line),
    ...(xs.length > 30 ? [`- +${xs.length - 30} more`] : []),
  ];
  const out = [
    `Post-merge run at ${sha10(i.commit)} (${i.branch}${i.cardRef ? `, after ${i.cardRef}` : ''}): ${what(i.kind, i.suite)} still fails, ${i.failing.length} failing test${i.failing.length === 1 ? '' : 's'}.`,
  ];
  if (fresh.length > 0) {
    out.push('', 'New failures (not on this card before):');
    out.push(
      ...list(fresh, (f) => [
        `- NEW ${label(f)}`,
        ...(f.message ? [`  ${cap(f.message, COMMENT_MESSAGE_MAX).replace(/\n/g, '\n  ')}`] : []),
      ]),
    );
  }
  if (still.length > 0) out.push('Still failing:', ...list(still, (f) => [`- ${label(f)}`]));
  if (gone.length > 0) out.push('No longer failing:', ...list(gone, (f) => [`- ${label(f)}`]));
  if (i.knownCount > 0) out.push(`Known environment-only failures ignored: ${i.knownCount}`);
  return out.join('\n');
}

/** The comment when the suite passes again; the card stays open. */
export const postMergeGreenComment = (i: {
  kind?: 'unit' | 'image';
  commit: string | null;
  runId: string;
  suite: string;
  branch: string;
}): string =>
  `suite green again at ${sha10(i.commit)} (post-merge run ${i.runId.slice(0, 8)}, ${what(i.kind, i.suite)}, ${i.branch}). This card stays open: finish or cancel it as usual.`;

/** The hook of GWP-187: every suite in its own transaction; one failing suite never stops the others. */
export async function applyPostMergeOutcome(ctx: Ctx, o: PostMergeRunOutcome): Promise<void> {
  if (o.runError) return runErrorNotice(ctx, o);
  const project = await one(ctx.pool, 'SELECT integration_tests FROM projects WHERE id=$1', [o.projectId]);
  const specs = project ? unitSuites(integrationTestsOf(project), o.repoId) : [];
  for (const s of o.suites) {
    const spec = specs.find((x) => x.name.toLowerCase() === s.name.toLowerCase());
    try {
      await judgeSuite(ctx, o, {
        name: s.name,
        outcome: s.outcome,
        failing: s.failing,
        reason: s.reason,
        environment: s.environment ?? null,
        outputTail: s.outputTail,
        cmd: spec ? [...spec.cmd] : null,
        cwd: spec ? spec.cwd : null,
      });
    } catch (err) {
      ctx.log.warn({ err, runId: o.runId, suite: s.name }, 'post-merge suite outcome not applied');
    }
  }
  for (const im of o.images ?? []) {
    if (im.outcome === 'skipped') continue;
    try {
      await judgeSuite(ctx, o, {
        name: im.name,
        outcome: im.outcome,
        failing: im.failing,
        reason: im.reason,
        environment: im.environment ?? null,
        outputTail: im.outputTail,
        cmd: null,
        cwd: null,
        kind: 'image',
        command: im.command,
      });
    } catch (err) {
      ctx.log.warn({ err, runId: o.runId, image: im.name }, 'post-merge image outcome not applied');
    }
  }
}

const envSubject = (o: PostMergeRunOutcome, suite: string): string =>
  `post-merge-env:${o.projectId}:${o.repoId}:${suite.trim().toLowerCase()}`;

/** A run that did not run at all: only a checkout or runner failure is worth a Desk item. */
async function runErrorNotice(ctx: Ctx, o: PostMergeRunOutcome): Promise<void> {
  const kind = o.runError?.kind;
  // transient: no database access at all (the no_workstation call runs inside its caller's open transaction)
  if (kind !== 'checkout' && kind !== 'runner_error') return;
  await withAppendTx(ctx.pool, async (tx) => {
    await couldNotRunNotice(ctx, tx, o, {
      name: '*',
      outcome: 'could_not_run',
      failing: [],
      reason: o.runError?.reason ?? 'it did not run',
      environment: null,
      outputTail: null,
      cmd: null,
      cwd: null,
    });
  });
}

/** Judges one suite in its own transaction, under a lock per project, repository and suite. */
export async function judgeSuite(ctx: Ctx, o: PostMergeRunOutcome, s: JudgedSuite): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    await exec(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
      `post-merge-bug:${o.projectId}:${o.repoId}:${s.name.trim().toLowerCase()}`,
    ]);
    if (s.outcome === 'could_not_run') {
      await couldNotRunNotice(ctx, tx, o, s);
      return;
    }
    // a verdict: the suite ran, so the could-not-run item of this suite (and of the whole run) is over
    await resolveEnvNotice(ctx, tx, o, s.name);
    await resolveEnvNotice(ctx, tx, o, '*');
    const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [o.projectId]);
    if (!project) return;
    const knownList = knownFailuresOf(project.post_merge_known_failures);
    let failing: FailingTest[] = s.outcome === 'failed' ? s.failing : [];
    if (s.outcome === 'failed' && failing.length === 0)
      failing = [{ file: '', name: '', message: cap(s.reason ?? (s.outputTail ?? '').slice(-1500), 1500) }];
    const known: Array<FailingTest & { reason: string }> = [];
    const effective: FailingTest[] = [];
    for (const f of failing) {
      const k = f.file ? knownFailureOf(knownList, o.repoId, s.name, f) : undefined;
      if (k) known.push({ ...f, reason: k.reason });
      else effective.push(f);
    }
    const open = await one(
      tx,
      `SELECT b.*, c.id, c.ref, c.org_id, c.project_id FROM post_merge_suite_bugs b JOIN cards c ON c.id = b.card_id
        WHERE b.project_id=$1 AND b.repo_id=$2 AND b.suite_key=lower(btrim($3))
          AND c.status NOT IN ('done','cancelled') AND c.merged_into_working_at IS NULL
        ORDER BY c.created_at LIMIT 1 FOR UPDATE OF b`,
      [o.projectId, o.repoId, s.name],
    );
    if (open && open.last_run_id === o.runId) return;
    const scope = projectScope(o.orgId, o.projectId);
    const cardRef = await refOf(tx, o.cardId);
    if (effective.length === 0) {
      if (!open || open.state !== 'failing') return;
      await ctx.store.append(
        [
          {
            streamId: streamId.card(open.id),
            event: {
              type: 'PostMergeSuiteBugUpdated',
              payload: {
                cardId: open.id,
                runId: o.runId,
                commit: o.commit,
                state: 'green',
                failing: [],
                seen: (open.seen ?? []) as Array<{ file: string; name: string }>,
                newFailures: [],
              },
            },
            actor: SYSTEM_ACTOR,
            scope,
          },
          cardMessage(
            open,
            { kind: 'system' },
            'system',
            postMergeGreenComment({
              kind: s.kind,
              commit: o.commit,
              runId: o.runId,
              suite: s.name,
              branch: o.branch,
            }),
            { postMergeRunId: o.runId, commit: o.commit },
          ),
        ],
        { tx },
      );
      return;
    }
    if (open) {
      const seenBefore = (open.seen ?? []) as Array<{ file: string; name: string }>;
      const seenKeys = new Set(seenBefore.map(failureKey));
      const newFailures = effective.filter((f) => !seenKeys.has(failureKey(f))).map(plain);
      const seen = [...seenBefore, ...newFailures].slice(0, 500);
      await ctx.store.append(
        [
          {
            streamId: streamId.card(open.id),
            event: {
              type: 'PostMergeSuiteBugUpdated',
              payload: {
                cardId: open.id,
                runId: o.runId,
                commit: o.commit,
                state: 'failing',
                failing: effective.slice(0, 60).map(plain),
                seen,
                newFailures: newFailures.slice(0, 60),
              },
            },
            actor: SYSTEM_ACTOR,
            scope,
          },
          cardMessage(
            open,
            { kind: 'system' },
            'system',
            postMergeComment({
              suite: s.name,
              kind: s.kind,
              branch: o.branch,
              cardRef,
              commit: o.commit,
              failing: effective,
              previous: (open.failing ?? []) as Array<{ file: string; name: string }>,
              seen: seenBefore,
              knownCount: known.length,
            }),
            { postMergeRunId: o.runId, commit: o.commit, newFailures: newFailures.length },
          ),
        ],
        { tx },
      );
      return;
    }
    const from = await one(tx, 'SELECT * FROM cards WHERE id=$1', [o.cardId]);
    if (!from) return;
    const { green, candidates } = await postMergeRange(tx, o, s.name, knownList, s.kind ?? 'unit');
    const context = postMergeBugContext({
      suite: s,
      repoName: o.repoName,
      branch: o.branch,
      cardRef,
      runId: o.runId,
      workstationName: o.workstationName,
      commit: o.commit,
      green,
      failing: effective,
      known,
      candidates,
    });
    const cmd = cmdLine(s);
    const first = failingTestLabel(effective[0] as FailingTest) || 'no test named';
    const isImage = s.kind === 'image';
    const title = `Post-merge: ${what(s.kind, s.name)} ${isImage ? 'does not pass' : 'fails'} in ${o.repoName}: ${first}${effective.length > 1 ? ` (+${effective.length - 1} more)` : ''}`;
    const failingFiles = [...new Set(effective.map((f) => f.file).filter(Boolean))];
    const candidatePaths = [...new Set(candidates.flatMap((c) => c.paths))];
    const affectedAreas = [...failingFiles, ...candidatePaths.filter((p) => !failingFiles.includes(p))].slice(
      0,
      30,
    );
    const bug = await spawnCardEvent(tx, {
      from,
      title: cap(title, 300),
      cardType: 'bug',
      origin: 'post_merge_suite',
      workflowKey: POST_MERGE_BUG_WORKFLOW === 'project' ? project.workflow_key : undefined,
      stage: 'build',
      status: 'queued',
      priority: POST_MERGE_BUG_PRIORITY,
      repoId: o.repoId,
      completionAction: 'merge',
      riskTier: null,
      fields: {
        context,
        requirements: isImage
          ? `Make the image "${s.name}" of ${o.repoName} build and pass its checks on ${o.branch}. Fix the Dockerfile or the code it copies in. Change a check only when it is stale against an intended change, and say in the handoff which check and which change (card or commit) it follows. Do not loosen or skip a check to make it pass.`
          : `Make the unit suite "${s.name}" of ${o.repoName} green on ${o.branch}. Fix the code when it is wrong. Change a test only when it is stale against an intended change, and say in the handoff which test and which change (card or commit) it follows. Do not skip, delete or loosen a failing test to make it pass.`,
        acceptanceCriteria: isImage
          ? [
              'Every failure listed in the context is gone',
              `The image "${s.name}" builds${s.command ? ` with \`${s.command}\`` : ''} (no push, no tag) and passes its checks and size limit on the card branch`,
              'The handoff says, per failure, whether the code or the check was wrong, and for a stale check which change it follows',
            ]
          : [
              'Every failing test listed in the context passes',
              `The whole suite "${s.name}" passes${cmd ? ` with \`${cmd}\`` : ''} on the card branch`,
              'The handoff says, per failing test, whether the code or the test was wrong, and for a stale test which change it follows',
            ],
        affectedAreas:
          affectedAreas.length > 0 ? affectedAreas.join('\n') : `${o.repoName}: suite "${s.name}"`,
        constraints:
          "Keep the change to what makes the suite green. Do not add tests to the known environment-only list; that is the owner's call.",
        testPlan: isImage
          ? `Build the image${s.command ? ` with \`${s.command}\`` : ''} (no push, no tag) and run its checks.`
          : cmd
            ? `Run the whole suite: \`${cmd}\` in \`${s.cwd ?? '.'}\` (not only the related tests).`
            : `Run the whole unit suite "${s.name}" (not only the related tests).`,
        postMergeSuite: { repoId: o.repoId, suite: s.name, runId: o.runId },
      },
    });
    const opened: AppendInput = {
      streamId: streamId.card(bug.cardId),
      event: {
        type: 'PostMergeSuiteBugOpened',
        payload: {
          cardId: bug.cardId,
          projectId: o.projectId,
          repoId: o.repoId,
          suite: s.name,
          runId: o.runId,
          commit: o.commit,
          failing: effective.slice(0, 60).map(plain),
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    };
    await ctx.store.append(
      [
        bug.event,
        opened,
        cardMessage(
          { id: bug.cardId, org_id: o.orgId, project_id: o.projectId },
          { kind: 'system' },
          'system',
          `Opened by the post-merge run ${o.runId.slice(0, 8)} at ${sha10(o.commit)}.`,
          { postMergeRunId: o.runId, commit: o.commit },
        ),
      ],
      { tx },
    );
    afterCommit(tx, () => ctx.services.dispatcher.trigger());
  });
}

async function refOf(db: Queryable, cardId: string): Promise<string | null> {
  const c = await one(db, 'SELECT ref FROM cards WHERE id=$1', [cardId]);
  return (c?.ref as string | undefined) ?? null;
}

/**
 * The last green post-merge run of this suite (passed, or failing only in known tests) on the same repository and
 * branch, and the cards merged since then up to this run (newest first, at most 20) with their changed paths.
 */
export async function postMergeRange(
  db: Queryable,
  o: PostMergeRunOutcome,
  suite: string,
  knownList: readonly KnownEnvFailure[],
  kind: 'unit' | 'image' = 'unit',
): Promise<{ green: { commit: string | null; at: string | null } | null; candidates: Candidate[] }> {
  const current = await one(db, 'SELECT requested_at FROM post_merge_runs WHERE id=$1', [o.runId]);
  const earlier = current
    ? await rows(
        db,
        `SELECT id, ran_commit, suites, images, requested_at, finished_at FROM post_merge_runs
          WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND status='done' AND id <> $4 AND requested_at < $5
          ORDER BY requested_at DESC LIMIT 50`,
        [o.projectId, o.repoId, o.branch, o.runId, current.requested_at],
      )
    : [];
  let green: Row | null = null;
  for (const r of earlier) {
    const entry = (
      Array.isArray(kind === 'image' ? r.images : r.suites) ? (kind === 'image' ? r.images : r.suites) : []
    )
      .map((x: unknown) =>
        (kind === 'image' ? PostMergeImageResultSchema : PostMergeSuiteResultSchema).safeParse(x),
      )
      .flatMap((p: { success: boolean; data?: unknown }) => (p.success ? [p.data as never] : []))
      .find((x: { name: string }) => x.name.toLowerCase() === suite.toLowerCase()) as
      | { outcome: string; failing: Array<{ file: string; name: string }> }
      | undefined;
    if (!entry || entry.outcome === 'could_not_run' || entry.outcome === 'skipped') continue;
    const allKnown =
      entry.outcome === 'failed' &&
      entry.failing.length > 0 &&
      entry.failing.every((f) => knownFailureOf(knownList, o.repoId, suite, f));
    if (entry.outcome === 'passed' || allKnown) {
      green = r;
      break;
    }
  }
  const runs = await rows(
    db,
    `SELECT card_ids, requested_at FROM post_merge_runs
      WHERE project_id=$1 AND repo_id=$2 AND branch=$3 AND ($4::timestamptz IS NULL OR requested_at > $4)
        AND ($5::timestamptz IS NULL OR requested_at <= $5)
      ORDER BY requested_at DESC`,
    [o.projectId, o.repoId, o.branch, green?.requested_at ?? null, current?.requested_at ?? null],
  );
  const ids: string[] = [];
  for (const r of runs)
    for (const id of [...((r.card_ids ?? []) as string[])].reverse()) if (!ids.includes(id)) ids.push(id);
  for (const id of [...o.cardIds].reverse()) if (!ids.includes(id)) ids.unshift(id);
  const pick = ids.slice(0, 20);
  const cards = pick.length
    ? await rows(
        db,
        `SELECT c.id, c.ref, c.title, d.paths FROM cards c LEFT JOIN card_diffs d ON d.card_id = c.id
          WHERE c.id = ANY($1::uuid[])`,
        [pick],
      )
    : [];
  const byId = new Map(cards.map((c) => [c.id as string, c]));
  return {
    green: green
      ? {
          commit: green.ran_commit ?? null,
          at: green.finished_at ? new Date(green.finished_at).toISOString() : null,
        }
      : null,
    candidates: pick.flatMap((id) => {
      const c = byId.get(id);
      if (!c) return [];
      return [
        {
          ref: c.ref as string,
          title: String(c.title ?? ''),
          paths: Array.isArray(c.paths) ? (c.paths as unknown[]).map(String) : [],
        },
      ];
    }),
  };
}

/** One environment Desk item per repository and suite while it is open; a repeat raises its counter. */
async function couldNotRunNotice(ctx: Ctx, tx: Tx, o: PostMergeRunOutcome, s: JudgedSuite): Promise<void> {
  const subjectKey = envSubject(o, s.name);
  const reason = s.reason ?? 'no result';
  const open = await one(
    tx,
    `SELECT id, repeat_count FROM desk_items WHERE subject_key=$1 AND status='open' FOR UPDATE`,
    [subjectKey],
  );
  const scope = projectScope(o.orgId, o.projectId);
  if (open) {
    await ctx.store.append(
      [
        {
          streamId: streamId.desk(open.id),
          event: {
            type: 'DeskItemRepeated',
            payload: {
              deskItemId: open.id,
              count: Math.max(1, Number(open.repeat_count ?? 1)) + 1,
              note: cap(`again at ${sha10(o.commit)}: ${cap(reason, 300)}`, 500),
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
      ],
      { tx },
    );
    return;
  }
  const devops = o.workstationId
    ? await devopsAgentOn(tx, o.workstationId, o.orgId, { strict: true })
    : undefined;
  const problem = o.workstationId ? environmentProblemOf(reason, o.workstationId) : null;
  const whole = s.name === '*';
  const cmd = cmdLine(s);
  const deskItemId = randomUUID();
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'escalation',
            subkind: DESK_SUBKIND.environmentProblem,
            subjectKey,
            title: cap(
              whole
                ? `${o.repoName}: the unit suites could not run after a merge`
                : s.kind === 'image'
                  ? `${o.repoName}: image "${s.name}" could not be built after a merge on ${o.workstationName ?? 'a workstation'}`
                  : `${o.repoName}: unit suite "${s.name}" could not run after a merge on ${o.workstationName ?? 'a workstation'}`,
              280,
            ),
            body: [
              `The post-merge ${s.kind === 'image' ? 'image build' : 'unit run'} could not get a result from ${whole ? 'the unit suites' : `${s.kind === 'image' ? 'image ' : ''}"${s.name}"${cmd ? ` (${cmd})` : ''}`} at ${sha10(o.commit)} on ${o.branch}: ${reason}.`,
              `${s.environment ? `It needed ${s.environment}. ` : ''}This is a problem on the workstation, not in the code, so no bug card was opened.`,
              'Let DevOps fix it, or fix it yourself and say what you did. The next merge runs the suite again.',
            ].join('\n'),
            options: [
              { id: ENV_OPTION_FIXED, label: 'It is fixed' },
              ...(devops ? [{ id: ENV_OPTION_DEVOPS, label: 'Let DevOps fix it' }] : []),
            ],
            blocking: false,
            pinned: false,
            projectId: o.projectId,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
            data: {
              postMerge: { runId: o.runId, repoId: o.repoId, suite: s.name, commit: o.commit },
              workstationId: o.workstationId,
              problemKey: subjectKey,
              ...(problem ? { target: problem.target, signature: problem.signature } : {}),
            },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ],
    { tx },
  );
}

async function resolveEnvNotice(ctx: Ctx, tx: Tx, o: PostMergeRunOutcome, suite: string): Promise<void> {
  const open = await one(tx, `SELECT id FROM desk_items WHERE subject_key=$1 AND status='open' FOR UPDATE`, [
    envSubject(o, suite),
  ]);
  if (!open) return;
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(open.id),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId: open.id,
            resolution: 'acknowledged',
            note: `The suite ran again at ${sha10(o.commit)}.`,
            by: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(o.orgId, o.projectId),
      },
    ],
    { tx },
  );
}
