import { randomUUID } from 'node:crypto';
import {
  bugDescription,
  type CiComparison,
  capSuiteBugs,
  ciCaseLine,
  classifyFailures,
  DESK_SUBKIND,
  DevOpsAccessSchema,
  e2eOnlyFailure,
  emptyFields,
  failureFromSection,
  parseSuiteBugs,
  parseTargetLine,
  type RunnerToServerOf,
  renderCiCounts,
  renderSandboxOnlySection,
  SUITE_BUGS_MAX,
  sandboxOnlyItems,
  streamId,
  type TestEnvProblem,
  type TestEvidence,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { ciEvidenceFor } from '../delivery/ci-compare.ts';
import { devopsQueueSentence } from '../dispatcher/devops.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { agentActor, cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { createDevOpsRequestIn } from './devops.ts';
import { environmentGateRefusal, environmentProblemGate, problemOfText } from './env-questions.ts';
import { bugJoinEvents } from './phases.ts';
import { failedRunLoop, greenRunEvents } from './regression-loop.ts';
import { spawnCardEvent } from './spawn.ts';
import { finalSuiteJobOf } from './suite-jobs.ts';
import { testReworkEvents } from './test-rework.ts';
import { reworkOrEscalateEvents } from './tester-loop.ts';

/**
 * A failed feature test (spec "Testing strategy"). A failure in the product sends the card itself back to Build as rework,
 * with the failure as its rework note (`testReworkEvents`, GWP-214): no child card. A failure in the E2E spec or its
 * fixtures is a rework of the tester: builders may not change those, so the card goes back to the tester
 * (`TestReworkRequested`), capped when it makes no progress.
 */
export async function testFailedEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  agentId: string,
  note: string,
  evidence: TestEvidence,
  /** The commit the reporting tester shift started at (`shifts.start_sha`). */
  headSha: string | null = null,
  /** The reporting tester shift: its suite results and start commit go into the rework note. */
  shift: { id: string; start_sha?: string | null } | null = null,
): Promise<AppendInput[]> {
  const title = evidence.title?.trim() || `Bug found testing ${card.ref}`;
  // The failure is in the E2E spec or its fixtures: builders may not change those, so a bug card for a builder could
  // never fix it. The card stays in Test and goes back to the tester.
  if (evidence.failureScope === 'e2e_spec')
    return reworkOrEscalateEvents(
      ctx,
      tx,
      card,
      agentId,
      evidence,
      title,
      note,
      `Test failed in the E2E spec itself ("${title}"). No bug card was created: only the tester may change E2E tests, so ${card.ref} stays in Test and goes back to the tester.`,
      headSha,
    );
  return testReworkEvents(ctx, tx, card, agentId, note, evidence, title, shift);
}

/** Outcome of a suite or regression card: green ends it; a genuine failure files a bug in Spec and a desk notice. */
export async function suiteOutcomeEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  ws: { id: string },
  agentId: string,
  pass: boolean,
  note: string,
  evidence: TestEvidence,
  headSha: string | null = null,
): Promise<AppendInput[]> {
  const kind = card.origin === 'regression' ? 'regression' : 'full_suite';
  const platform = card.fields?.platform as 'web' | 'mobile' | undefined;
  const scope = projectScope(card.org_id, card.project_id);
  const actor = agentActor(agentId);
  const events: AppendInput[] = [];
  const target = pass ? null : parseTargetLine(note);
  // P4: a failed regression run on a project with the regression loop on is followed until a rerun is green.
  const loopOn =
    kind === 'regression' &&
    !!(await one(tx, 'SELECT regression_loop FROM projects WHERE id=$1', [card.project_id]))?.regression_loop;
  // A mismatch run is followed at once; a failed run is followed only after filing, when a bug card exists to wait for.
  let followed =
    !pass && loopOn && target?.kind === 'mismatch' ? await failedRunLoop(tx, card, ws.id, platform) : null;
  if (pass) {
    events.push({
      streamId: streamId.card(card.id),
      event: { type: 'FullSuitePassed', payload: { suiteCardId: card.id, evidence, kind, platform } },
      actor,
      scope,
    });
    events.push(
      cardMessage(card, { kind: 'agent', agentId }, 'evidence', `Suite passed: ${evidence.summary}`),
    );
    if (kind === 'regression') events.push(...(await greenRunEvents(tx, card)));
  } else if (target?.kind === 'mismatch') {
    // P3: the target app does not run the commit under test, so its failures say nothing about this code. No bug cards.
    const deskItemId = randomUUID();
    const tested = headSha ? headSha.slice(0, 12) : 'unknown';
    events.push(
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'FullSuiteFailed',
          payload: {
            suiteCardId: card.id,
            evidence,
            testSideFixed: false,
            kind,
            platform,
            targetMismatch: {
              deployedCommit: target.deployed,
              testedCommit: headSha,
              line: target.line.slice(0, 500),
            },
            ...(followed ? { loop: followed.loop } : {}),
          },
        },
        actor,
        scope,
      },
      cardMessage(
        card,
        { kind: 'agent', agentId },
        'evidence',
        `Suite not judged: the target runs another commit (${target.line}). No bug was filed.`,
      ),
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: DESK_SUBKIND.regressionTargetMismatch,
            title: `${card.ref}: the ${platform ? `${platform} ` : ''}app under test runs another build`,
            body: `${card.ref} tested commit ${tested}, but the target app runs ${target.deployed ?? 'another build'} (the tester reported: "${target.line}"). No bug cards were filed, because the failures may come from the old build.\n\n${followed ? 'The regression loop asks the DevOps engineer to redeploy the app; the run starts again when that is done.' : `Redeploy the app so it runs the tested commit, then start the ${kind === 'regression' ? 'regression run' : 'suite'} again.`}`,
            options: [],
            blocking: false,
            pinned: false,
            cardId: card.id,
            projectId: card.project_id,
            affectedCardIds: [card.id],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    );
  } else {
    // One report lists every bug of the run, a `Bug:` section each (P2); a note without sections is one bug.
    const title = evidence.title?.trim() || `E2E failure in ${card.ref}`;
    const parsed = parseSuiteBugs(note, title, Number.POSITIVE_INFINITY);
    const { preamble } = parsed;
    const project = (await one(tx, 'SELECT workflow_key FROM projects WHERE id=$1', [
      card.project_id,
    ])) as Row;
    // GWP-385: every failure is compared with CI on the exact commit it ran at, in code and not by the tester. Unit
    // suites ran in the tester shift (at its start commit); end-to-end failures ran in the suite job's checkout.
    const hostedCi = evidence.hostedCi;
    const suiteJob = await finalSuiteJobOf(tx, card.id);
    const e2eCommit = (suiteJob?.commit as string | null) ?? headSha;
    const ciEvidence = await ciEvidenceFor(tx, card, headSha, hostedCi);
    const compared = new Map<string, CiComparison>(
      classifyFailures(
        parsed.bugs.map((b) => failureFromSection(b, { e2eRoot: 'e2e' })),
        ciEvidence,
        headSha,
      ).map((c) => [c.failure.key, c]),
    );
    // The cap on bugs applies after the comparison: sandbox-only failures take no slot and are never folded away.
    const { bugs, overflow } = capSuiteBugs(
      parsed.bugs.filter((b) => compared.get(b.failureKey)?.kind !== 'sandbox_only'),
    );
    const sandboxOnly: CiComparison[] = parsed.bugs
      .map((b) => compared.get(b.failureKey))
      .filter((c): c is CiComparison => c?.kind === 'sandbox_only');
    const failedPayload = {
      suiteCardId: card.id,
      evidence,
      testSideFixed: false,
      kind,
      platform,
    } as Record<string, unknown>;
    events.push({
      streamId: streamId.card(card.id),
      event: { type: 'FullSuiteFailed', payload: failedPayload as never },
      actor,
      scope,
    });
    // `next_card_number` is read before the projection runs: each spawned card takes the next offset.
    let offset = 0;
    const filed: string[] = [];
    const seen: string[] = [];
    for (const b of bugs) {
      const cmp = compared.get(b.failureKey);
      const ciLine =
        cmp?.kind === 'file' ? ciCaseLine(cmp.failure.kind === 'e2e' ? e2eCommit : headSha, cmp) : '';
      const open = await openSuiteBug(tx, card.project_id, b.failureKey, b.titleKey);
      if (open) {
        events.push(
          {
            streamId: streamId.card(open.id),
            event: {
              type: 'RegressionBugSeenAgain',
              payload: {
                runCardId: card.id,
                bugCardId: open.id,
                failureKey: b.failureKey,
                titleKey: b.titleKey,
                title: b.title,
              },
            },
            actor,
            scope,
          },
          cardMessage(
            open,
            { kind: 'system' },
            'system',
            `${card.ref} hit this bug again (${evidence.summary.trim() || 'suite failed'}). No second bug card was filed.\n\n${b.body}${ciLine ? `\n\n${ciLine}` : ''}`.trim(),
          ),
        );
        seen.push(open.ref);
        continue;
      }
      // No target line counts as unknown (the report is refused only on regression-loop projects, P4).
      const caveat = target?.kind === 'match' ? '' : `${UNCONFIRMED_TARGET}\n\n`;
      const description = bugDescription({
        note:
          caveat +
          (preamble ? `${b.body}\n\nRun notes:\n${preamble}` : b.body) +
          (ciLine ? `\n\n${ciLine}` : ''),
        evidence,
        parentRef: card.ref,
      });
      const bug = await spawnCardEvent(
        tx,
        {
          from: card,
          title: b.title,
          cardType: 'bug',
          origin: card.origin,
          workflowKey: project.workflow_key,
          status: 'draft',
          fields: { ...emptyFields('code'), context: description },
          parentCardId: card.id,
          completionAction: card.completion_action,
        },
        offset++,
      );
      const deskItemId = randomUUID();
      events.push(
        bug.event,
        {
          streamId: streamId.card(bug.cardId),
          event: {
            type: 'BugReported',
            payload: {
              ...(kind === 'regression' ? { regressionCardId: card.id } : { suiteCardId: card.id }),
              title: b.title,
              description,
              evidence,
              bugCardId: bug.cardId,
              deskItemId,
              failureKey: b.failureKey,
              ...(cmp?.kind === 'file' ? { ciCase: cmp.ciCase } : {}),
            },
          },
          actor,
          scope,
        },
        {
          streamId: streamId.desk(deskItemId),
          event: {
            type: 'DeskItemCreated',
            payload: {
              deskItemId,
              kind: 'alert',
              subkind: DESK_SUBKIND.bugReported,
              title: `${kind === 'regression' ? 'Regression' : 'Full-suite'} failure: ${b.title}`,
              body: `${description}\n\nBug card ${bug.ref} is in Spec for the BA. Nothing is blocked; prioritise the fix or leave it in the queue.`,
              options: [],
              blocking: false,
              pinned: false,
              cardId: bug.cardId,
              projectId: card.project_id,
              affectedCardIds: [bug.cardId],
              askedBy: { kind: 'system' },
            },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        // A bug filed after finalize joins the phase it came from, and the phase waits for it (owner decision A6).
        // Only the first bug reopens the phase: a second reopen in the same append would read a stale phase status.
        ...(await bugJoinEvents(
          tx,
          bug.cardId,
          bug.ref,
          card,
          { orgId: card.org_id, projectId: card.project_id },
          { reopen: filed.length === 0 },
        )),
      );
      filed.push(bug.ref);
    }
    const items = sandboxOnlyItems(sandboxOnly);
    const counts = {
      filed: filed.length,
      sandboxOnly: items.length,
      alreadyOpen: seen.length,
      overLimit: overflow,
    };
    // Nothing left to fix: the regression loop would wait on no bug card, so it is not attached.
    if (loopOn && filed.length + seen.length > 0) {
      followed = await failedRunLoop(tx, card, ws.id, platform);
      failedPayload.loop = followed.loop;
    }
    failedPayload.ciComparison = {
      commit: headSha ?? '',
      counts,
      sandboxOnly: items.slice(0, 200),
      sources: (ciEvidence?.sources ?? []).map((x) => ({
        source: x.source,
        state: x.state,
        detail: x.detail,
      })),
    };
    const parts = [
      items.length && !filed.length && !seen.length
        ? `Suite failed only on the computer: ${items.length} failure${items.length === 1 ? '' : 's'} passed in CI on ${(headSha ?? '').slice(0, 12)}. No bug card was filed.`
        : `Suite failed: ${evidence.summary}`,
    ];
    if (bugs.length > 1 || seen.length) {
      if (filed.length) parts.push(`Filed: ${filed.join(', ')}.`);
      if (seen.length) parts.push(`Already open: ${seen.join(', ')}.`);
    }
    if (overflow)
      parts.push(
        `${overflow} more section(s) past the limit of ${SUITE_BUGS_MAX} were added to the last bug card.`,
      );
    const lines = [parts.join(' ')];
    if (items.length)
      lines.push('', renderCiCounts(counts), '', 'Only on the computer:', ...renderSandboxOnlySection(items));
    else if (ciEvidence) lines.push('', renderCiCounts(counts));
    if (loopOn && !followed) lines.push('', 'The regression loop stops: there is nothing to fix.');
    events.push(cardMessage(card, { kind: 'agent', agentId }, 'evidence', lines.join('\n')));
  }
  // after FullSuiteFailed: its loop row must exist before a stop (cap) applies to it
  if (followed) events.push(...followed.events);
  // The throwaway suite worktree and its branch are not needed any more.
  if (card.worktree_path)
    await enqueueRunnerCommand(tx, ws.id, 'worktree.remove', {
      path: card.worktree_path,
      branchName: card.branch_name ?? undefined,
      deleteBranch: true,
    });
  return events;
}

/** The caveat on a bug card whose run could not confirm which commit the target app runs (P3). */
export const UNCONFIRMED_TARGET =
  'The deployed commit of the target was not confirmed; this failure may come from an older build.';

/**
 * The open bug card a suite run already filed for this failure (same failing test or same title), if any. A bug from a
 * note without sections (`note:` key) has the report title, which can be generic: it only matches a bug filed from a
 * section with exactly that title, never another such note.
 */
async function openSuiteBug(
  tx: Tx,
  projectId: string,
  failureKey: string,
  titleKey: string,
): Promise<Row | undefined> {
  if (failureKey.startsWith('note:')) [failureKey, titleKey] = [titleKey, ''];
  return one(
    tx,
    `SELECT bc.id, bc.ref, bc.org_id, bc.project_id FROM suite_run_bugs b JOIN cards bc ON bc.id = b.bug_card_id
      WHERE bc.project_id = $1 AND bc.card_type = 'bug' AND bc.status NOT IN ('done', 'cancelled')
        AND bc.merged_into_working_at IS NULL AND (b.failure_key = $2 OR b.title_key = $3)
      ORDER BY bc.created_at LIMIT 1`,
    [projectId, failureKey, titleKey],
  );
}

export const PROBLEM_TEXT: Record<TestEnvProblem, string> = {
  sandbox: 'The agent hit a problem with its private space or a permission',
  tooling: 'The agent hit a problem with the tools on this computer',
  app_not_deployed: 'The application is not deployed or not running on this computer',
  docker_missing: 'Docker is not installed or not running on this computer',
  run_plan_missing: 'There is no run plan for this project on this computer yet',
  run_failed: 'The test environment did not come up',
  target_unreachable: 'The deploy target under test does not answer',
};

/**
 * A blocking desk item: the card cannot be tested until a person fixes the environment and resolves it. Used when the
 * DevOps engineer cannot help (no access, none on the workstation) or already tried twice.
 */
export function testEnvironmentHardStop(
  card: Row,
  problem: TestEnvProblem,
  detail: string,
  why: string,
): AppendInput[] {
  const deskItemId = randomUUID();
  const suffix = detail ? ` (${detail})` : '';
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'escalation',
          subkind: DESK_SUBKIND.testEnvironment,
          title: `${card.ref} cannot be tested: ${PROBLEM_TEXT[problem].toLowerCase()}`,
          body: `${PROBLEM_TEXT[problem]}${suffix}. ${why}\n\nFix the environment (or grant the DevOps engineer the access it needs), then resolve this item and the card returns to the Test queue.`,
          options: [],
          blocking: true,
          pinned: true,
          cardId: card.id,
          projectId: card.project_id,
          affectedCardIds: [card.id],
          askedBy: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

/**
 * `shift.rejected{environment_not_ready}` of a tester shift: ask this workstation's DevOps engineer and park the card
 * until the request completes. Docker missing without install access (or a second failed attempt) is a hard stop:
 * a blocking desk item. Returns the events to append before the claim release.
 */
export async function environmentNotReadyEvents(
  ctx: Ctx,
  tx: Tx,
  ws: { id: string; userId: string },
  card: Row,
  env: NonNullable<RunnerToServerOf<'shift.rejected'>['environment']>,
  /** Lean Team v3 (`aom question --topic environment|sandbox|tooling`): who asks, and what the request says. */
  opts: {
    summary?: string;
    requestedBy?: { kind: 'agent'; id: string; name?: string };
    /** A question, not a tester's rejection: the tester-only "test without an environment" shortcut does not apply. */
    fromQuestion?: boolean;
  } = {},
): Promise<AppendInput[]> {
  const problem = env.problem;
  // The same environment problem already has an open or recently answered question for the owner: no second request.
  const known = env.detail ? problemOfText(env.detail, ws.id) : null;
  const gate = known ? await environmentProblemGate(tx, card.org_id, known.key, ctx.clock.now()) : undefined;
  if (gate)
    return [
      // An open question holds the card: it waits on that item and returns to the queue when it is answered.
      ...(gate.state === 'open'
        ? [
            {
              streamId: streamId.desk(gate.deskItemId),
              event: {
                type: 'QuestionMadeBlocking' as const,
                payload: { deskItemId: gate.deskItemId, cardId: card.id },
              },
              actor: SYSTEM_ACTOR,
              scope: projectScope(card.org_id, card.project_id),
            },
          ]
        : []),
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${environmentGateRefusal(gate)} No DevOps request was made.`,
        {
          problem,
          deskItemId: gate.deskItemId,
        },
      ),
    ];
  // "Test without an environment" is on for the project: no DevOps request, the tester carries on with what it has.
  const policy = await one(tx, 'SELECT test_without_environment FROM projects WHERE id=$1', [
    card.project_id,
  ]);
  if (policy?.test_without_environment && !opts.fromQuestion)
    return [
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `${PROBLEM_TEXT[problem]}. This project allows testing without an environment, so ${card.ref} goes back to the tester, who runs what it can and records that no environment was used.`,
        { problem },
      ),
    ];
  const wsRow = (await one(tx, 'SELECT devops_access FROM workstations WHERE id=$1', [ws.id])) as Row;
  const access = DevOpsAccessSchema.parse(wsRow?.devops_access ?? {});
  const canInstall = problem !== 'docker_missing' || (access.allowInstall && access.allowDocker);
  const scope = projectScope(card.org_id, card.project_id);
  const detail = env.detail ? ` (${env.detail})` : '';

  const hardStop = (why: string): AppendInput[] =>
    testEnvironmentHardStop(card, problem, env.detail ?? '', why);

  if (!canInstall) return hardStop('The DevOps engineer cannot install Docker with the access it has.');
  if (Number(card.env_parks) >= 2) return hardStop('The DevOps engineer already tried to fix this twice.');
  let requestId: string;
  try {
    const summary =
      opts.summary ??
      (problem === 'docker_missing'
        ? `Install Docker and make sure it is running: ${card.ref} needs it to run its E2E tests${detail}.`
        : `Start the app: deploy and run the application so the E2E tests of ${card.ref} can run${detail}.`);
    ({ requestId } = await createDevOpsRequestIn(ctx, tx, {
      workstationId: ws.id,
      summary,
      requestedBy: opts.requestedBy ?? { kind: 'system', id: null, name: 'Test environment check' },
      cardId: card.id,
      // 1.10.0 (R18-D): the card organization's own engineer only, never another organization's.
      orgId: card.org_id,
      strictOrg: true,
      ...(known ? { problemKey: known.key } : {}),
    }));
  } catch {
    return hardStop('This computer has no DevOps engineer to ask.');
  }
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'TestEnvironmentParked',
        payload: { cardId: card.id, requestId, problem, detail: env.detail ?? '' },
      },
      actor: SYSTEM_ACTOR,
      scope,
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `${PROBLEM_TEXT[problem]}${detail}. The DevOps engineer was asked to fix it; ${card.ref} is parked until the request completes.${await devopsQueueSentence(tx, requestId, { asWaited: true, now: ctx.clock.now(), runners: ctx.services.runners })}`,
      { requestId, problem },
    ),
  ];
}
