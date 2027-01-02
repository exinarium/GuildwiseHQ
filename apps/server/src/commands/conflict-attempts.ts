import { randomUUID } from 'node:crypto';
import { DESK_SUBKIND, streamId } from '@aom/shared';
import type { Ctx } from '../context.ts';
import type { Row } from '../db/sql.ts';
import { one } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { cardEscalationChoices, repoConflictChoices } from './card-escalation.ts';
import { cardMessage, orgScope, projectScope, SYSTEM_ACTOR } from './common.ts';
import { createDevOpsRequestIn, devopsAgentOn } from './devops.ts';

/** G-Q2: how many times DevOps tries before the conflict goes to the desk. */
export const MAX_CONFLICT_ATTEMPTS = 2;

const list = (files: readonly string[]) =>
  files.length ? files.map((f) => `- ${f}`).join('\n') : '- (unknown)';

/** The instruction DevOps gets for a card whose rebase conflicted. Exported for tests. */
export function cardConflictBrief(
  card: Row,
  attempt: number,
  stage: string,
  baseBranch: string,
  files: readonly string[],
): string {
  const branch = card.branch_name ?? '(the card branch)';
  const tmp = `conflict/${card.ref}-a${attempt}`;
  const base = baseBranch || 'the working branch';
  return [
    `Resolve a merge conflict for card ${card.ref} ("${card.title}"). This is attempt ${attempt} of ${MAX_CONFLICT_ATTEMPTS}.`,
    `The card branch ${branch} no longer rebases cleanly onto ${base} (it conflicted before the ${stage} stage).`,
    `Conflicted files:\n${list(files)}`,
    card.worktree_path
      ? `The card's worktree is ${card.worktree_path}; nobody else is using it while you work.`
      : '',
    'Do this:',
    `1. Work in a SCRATCH worktree, never in the card's own worktree: from the repository that holds the card worktree run \`git worktree add -b ${tmp} <a new folder under your temp directory> ${branch}\` and do steps 2 and 3 there. The card's worktree stays exactly as it is until step 4, so a failure or a full disk never leaves it on a conflict branch.`,
    `2. Fetch origin with \`aom git fetch --repo <the scratch worktree>\` (it works in every repository; in one that posts as an app it is the only fetch allowed) and MERGE origin/${base} into ${tmp} (never rebase: the result must build on ${branch}). Resolve every conflict so that the intent of BOTH sides is kept, commit the merge, and change nothing else (no refactoring, no behaviour change): a reviewer reads the resolution next.`,
    '3. Run the project build and its unit tests.',
    `4. Leave the card worktree and ${branch} alone (you may not move a card branch). Only if the tests pass, finish with \`aom devops-done --summary "Resolved: ..."\`: the runner then moves ${branch} forward to ${tmp} itself and removes the scratch worktree.`,
    `5. If you cannot resolve it or the tests fail: remove the scratch worktree, delete ${tmp}, and finish with "Not resolved: ..." saying what blocked you.`,
    'Never force-push and never push to the working branch. The card goes back through review and test afterwards.',
    'Finish with `aom devops-done --summary "Resolved: ..."` or `--summary "Not resolved: ..."` in plain language.',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * G-Q2, a card's rebase conflicted (before test, or at finalize): DevOps tries to resolve it on a branch first. The card
 * waits for that attempt (parked on the request), then goes to Rework as before, so review and test run again; the
 * thread says what happened and the user gets a notice. After {@link MAX_CONFLICT_ATTEMPTS} failed attempts the
 * conflict goes to the desk instead. Returns events for the caller to append AFTER the `RebaseConflict` event; empty
 * when the workstation has no DevOps engineer (the old behaviour: Rework for the builder).
 */
export async function cardConflictAttemptEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  workstationId: string,
  stage: string,
  baseBranch: string,
  files: readonly string[],
): Promise<AppendInput[]> {
  // Second line of defence: a "conflict" without files is not a conflict and never starts a DevOps attempt.
  if (files.length === 0) return [];
  // 1.10.0 (R18-D): only the card organization's own engineer, never another organization's on the same machine.
  const agent = await devopsAgentOn(tx, workstationId, card.org_id, { strict: true });
  if (!agent) return [];
  const prior = await one(
    tx,
    `SELECT count(*)::int AS n FROM devops_requests WHERE card_id=$1 AND origin='conflict'`,
    [card.id],
  );
  const attempt = Number(prior?.n ?? 0) + 1;
  const scope = projectScope(card.org_id, card.project_id);
  if (attempt > MAX_CONFLICT_ATTEMPTS) {
    const open = await one(tx, `SELECT 1 FROM desk_items WHERE card_id=$1 AND subkind=$2 AND status='open'`, [
      card.id,
      DESK_SUBKIND.conflictUnresolved,
    ]);
    if (open) return [];
    const deskItemId = randomUUID();
    return [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'escalation',
            subkind: DESK_SUBKIND.conflictUnresolved,
            title: `${card.ref} has a conflict DevOps could not resolve`,
            body: `DevOps tried ${MAX_CONFLICT_ATTEMPTS} times to combine the card's branch with ${baseBranch || 'the working branch'} and the conflict is still there.\n\nConflicted files:\n${list(files)}\n\nThe card is back in Rework. Decide who should combine the changes.`,
            ...cardEscalationChoices(DESK_SUBKIND.conflictUnresolved),
            blocking: false,
            pinned: true,
            cardId: card.id,
            projectId: card.project_id,
            affectedCardIds: [card.id],
            askedBy: { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `DevOps could not resolve the conflict after ${MAX_CONFLICT_ATTEMPTS} attempts. It is on the desk now.`,
      ),
    ];
  }
  // One DevOps shift per conflict: while Ada's own request for the card is open, no conflict request is opened and no
  // attempt is used; the card goes to Rework as with no DevOps engineer, and the thread says why.
  const ada = await one(
    tx,
    `SELECT id FROM devops_requests WHERE card_id=$1 AND origin='ceo'
        AND status IN ('queued','running','needs_approval') AND ada_closed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [card.id],
  );
  if (ada) {
    const id = String(ada.id);
    return [
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `DevOps is already working on request ${id.slice(0, 8)} for ${card.ref} (filed by Ada); no second DevOps attempt is started on this conflict. The card goes to Rework and the builder combines the branches.`,
        { requestId: id },
      ),
    ];
  }
  const { requestId } = await createDevOpsRequestIn(ctx, tx, {
    workstationId,
    summary: cardConflictBrief(card, attempt, stage, baseBranch, files),
    requestedBy: { kind: 'system', id: null, name: 'Conflict handling' },
    cardId: card.id,
    orgId: card.org_id,
    strictOrg: true,
    origin: 'conflict',
    context: { cardId: card.id },
  });
  const noticeId = randomUUID();
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'ConflictAttemptStarted',
        payload: {
          cardId: card.id,
          requestId,
          attempt,
          source: stage === 'finalize' ? 'finalize' : 'rebase',
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `DevOps is trying to resolve the conflict on a separate branch (attempt ${attempt} of ${MAX_CONFLICT_ATTEMPTS}). The card waits for it, then review and test run again.`,
      { requestId, attempt },
    ),
    {
      streamId: streamId.desk(noticeId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: noticeId,
          kind: 'alert',
          subkind: DESK_SUBKIND.conflictAttempt,
          title: `DevOps is resolving a conflict on ${card.ref}`,
          body: `The card's branch conflicted with ${baseBranch || 'the working branch'}. DevOps works on it on a separate branch (attempt ${attempt} of ${MAX_CONFLICT_ATTEMPTS}); review and tests run again afterwards. Nothing for you to do unless it goes wrong.`,
          options: [],
          blocking: false,
          pinned: false,
          cardId: card.id,
          projectId: card.project_id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          // Cancelling the request closes this notice with it.
          data: { devopsRequestId: requestId },
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    },
  ];
}

/**
 * G-Q2 for hygiene: a repository's working branch and its remote could not be combined. DevOps gets a follow-up request
 * to resolve it on a branch (tests first); after two attempts in a day it becomes a desk escalation. A repository has one
 * working branch, so it has at most one conflict at a time: no new request while one of its conflict requests is still
 * open, and at most one open working-branch conflict Desk item (keyed {@link repoConflictSubject}), updated in place.
 */
export async function hygieneConflictEvents(
  ctx: Ctx,
  tx: Tx,
  req: Row,
  repo: { repoId: string; projectId: string; name: string; localPath: string; workingBranch: string | null },
  detail: string,
): Promise<AppendInput[]> {
  const prior = await one(
    tx,
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS n,
            count(*) FILTER (WHERE status IN ('queued','needs_approval','running'))::int AS open
       FROM devops_requests WHERE origin='conflict' AND context->>'repoId' = $1`,
    [repo.repoId],
  );
  // The same conflict is still being worked on: no second request and no second Desk item.
  if (Number(prior?.open ?? 0) > 0) return [];
  const attempt = Number(prior?.n ?? 0) + 1;
  const wb = repo.workingBranch ?? 'the working branch';
  const project = await one(tx, 'SELECT org_id FROM projects WHERE id=$1', [repo.projectId]);
  const scope = project ? projectScope(project.org_id, repo.projectId) : orgScope(req.org_id);
  const orgId: string = project?.org_id ?? req.org_id;
  const open = await openRepoConflictItem(tx, orgId, repo.repoId);
  // An open escalation is the decision point: a person decides on it, DevOps does not start again meanwhile. Below the
  // attempt limit it was raised for another reason (no DevOps engineer, for one), so its text stays as it is.
  if (open?.subkind === DESK_SUBKIND.conflictUnresolved && attempt <= MAX_CONFLICT_ATTEMPTS) return [];
  if (attempt > MAX_CONFLICT_ATTEMPTS) {
    return repoConflictItemEvents(open, scope, repo, {
      kind: 'escalation',
      subkind: DESK_SUBKIND.conflictUnresolved,
      title: `${repo.name}: ${wb} and its remote still conflict`,
      body: `DevOps tried ${MAX_CONFLICT_ATTEMPTS} times to combine ${wb} with its remote and could not.\n\n${detail}\n\norigin/${wb} may also have been rewritten (force-pushed) in a way the Guildwise app could not recognise. Someone has to combine them in ${repo.localPath}.`,
      pinned: true,
      choices: repoConflictChoices(),
    });
  }
  // Routine housekeeping (no request, no agent): only the organization's own engineer takes the conflict (a shared
  // workstation never hands one tenant's repository to another's), and with none a pinned Desk item asks a person.
  const routine = req.origin === 'housekeeping';
  try {
    await createConflictRequest(ctx, tx, req, repo, attempt, wb, detail, routine);
  } catch (err) {
    if (!routine || !(err instanceof HttpError) || err.code !== 'no_devops_agent') throw err;
    return noEngineerConflictEvents(tx, repo, wb, detail, scope, orgId);
  }
  return repoConflictItemEvents(open, scope, repo, {
    kind: 'alert',
    subkind: DESK_SUBKIND.conflictAttempt,
    title: `DevOps is resolving a conflict in ${repo.name}`,
    body: `${wb} and its remote could not be combined during hygiene. DevOps tries on a separate branch and runs the tests first (attempt ${attempt} of ${MAX_CONFLICT_ATTEMPTS}).`,
    pinned: false,
  });
}

type ConflictRepo = Parameters<typeof hygieneConflictEvents>[3];

async function createConflictRequest(
  ctx: Ctx,
  tx: Tx,
  req: Row,
  repo: ConflictRepo,
  attempt: number,
  wb: string,
  detail: string,
  strictOrg: boolean,
): Promise<void> {
  await createDevOpsRequestIn(ctx, tx, {
    workstationId: req.workstation_id,
    ...(strictOrg ? { strictOrg: true } : {}),
    summary: [
      `Resolve a merge conflict in ${repo.name} (${repo.localPath}). This is attempt ${attempt} of ${MAX_CONFLICT_ATTEMPTS}.`,
      `Repository hygiene could not combine the working branch ${wb} with origin/${wb}: ${detail}`,
      'Do this:',
      `1. Work in a SCRATCH worktree, never in ${repo.localPath} itself: from ${repo.localPath} run \`git worktree add -b conflict/${wb.replaceAll('/', '-')}-a${attempt} <a new folder under your temp directory> ${wb}\`, then MERGE origin/${wb} there (one merge commit, never a rebase), resolving only the conflicted files so the intent of both sides is kept. Change nothing else: the runner refuses a merge that touches other files.`,
      '2. Run the project build and its unit tests in the scratch worktree.',
      `3. Leave ${wb} alone (you may not move, reset or push it). Only if the tests pass, finish with \`aom devops-done --summary "Resolved: ..."\`: the runner moves ${wb} forward to your merge itself, and repository hygiene pushes it later.`,
      `   If \`git reflog show origin/${wb}\` shows an earlier origin/${wb} that is not an ancestor of the current one, origin may have been rewritten: do not merge or reset anything; remove the scratch worktree and finish with "Not resolved: origin/${wb} may have been rewritten".`,
      '4. Otherwise remove the scratch worktree and its branch and finish with "Not resolved: ..." saying what blocked you.',
      'Finish with `aom devops-done --summary "Resolved: ..."` or `--summary "Not resolved: ..."` in plain language.',
    ].join('\n'),
    requestedBy: { kind: 'system', id: null, name: 'Conflict handling' },
    orgId: req.org_id,
    origin: 'conflict',
    // T7: the runner moves the working branch after "Resolved:" only for this clone and branch
    context: {
      repoId: repo.repoId,
      projectId: repo.projectId,
      localPath: repo.localPath,
      ...(repo.workingBranch ? { workingBranch: repo.workingBranch } : {}),
    },
  });
}

/** Desk subject of a repository's working-branch conflict: one open item per repository, whatever its subkind. */
export const repoConflictSubject = (repoId: string) => `housekeeping_conflict:${repoId}`;
/** The old name, kept for callers that still use it. */
export const housekeepingConflictSubject = repoConflictSubject;

type OpenConflictItem = { id: string; subkind: string; title: string; body: string };

async function openRepoConflictItem(
  tx: Tx,
  orgId: string,
  repoId: string,
): Promise<OpenConflictItem | undefined> {
  const row = await one(
    tx,
    `SELECT id, subkind, title, body FROM desk_items WHERE org_id=$1 AND subject_key=$2 AND status='open'
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, repoConflictSubject(repoId)],
  );
  return row?.id
    ? {
        id: String(row.id),
        subkind: String(row.subkind),
        title: String(row.title),
        body: String(row.body ?? ''),
      }
    : undefined;
}

/**
 * Raise or update the one working-branch conflict Desk item of a repository: none open -> create it; one open with the
 * same subkind -> update its title and body; an open attempt alert when the escalation is due -> close the alert and
 * create the escalation in the same append (an alert cannot turn into a pinned escalation by an update).
 */
function repoConflictItemEvents(
  open: OpenConflictItem | undefined,
  scope: AppendInput['scope'],
  { repoId, projectId: repoProjectId }: { repoId: string; projectId: string },
  next: {
    kind: 'alert' | 'escalation';
    subkind: string;
    title: string;
    body: string;
    pinned: boolean;
    choices?: ReturnType<typeof repoConflictChoices>;
  },
): AppendInput[] {
  if (open && open.subkind === next.subkind) {
    // Nothing new to say: no event, so each hygiene run does not add a no-op update.
    if (open.title === next.title && open.body === next.body) return [];
    return [
      {
        streamId: streamId.desk(open.id),
        event: {
          type: 'DeskItemUpdated',
          payload: { deskItemId: open.id, title: next.title, body: next.body },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ];
  }
  const events: AppendInput[] = [];
  if (open) {
    events.push({
      streamId: streamId.desk(open.id),
      event: {
        type: 'DeskItemResolved',
        payload: {
          deskItemId: open.id,
          resolution: 'acknowledged',
          note: 'Replaced by the newer item about the same conflict.',
          by: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope,
    });
  }
  const deskItemId = randomUUID();
  events.push({
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'DeskItemCreated',
      payload: {
        deskItemId,
        kind: next.kind,
        subkind: next.subkind,
        title: next.title,
        body: next.body,
        ...(next.choices ?? { options: [] }),
        blocking: false,
        pinned: next.pinned,
        projectId: repoProjectId,
        affectedCardIds: [],
        askedBy: { kind: 'system' },
        subjectKey: repoConflictSubject(repoId),
      },
    },
    actor: SYSTEM_ACTOR,
    scope,
  });
  return events;
}

/**
 * Routine housekeeping found a conflict and the organization has no DevOps engineer on that workstation: one pinned
 * Desk escalation, updated (not repeated) while it is open (the next runs find the same conflict).
 */
async function noEngineerConflictEvents(
  tx: Tx,
  repo: ConflictRepo,
  wb: string,
  detail: string,
  scope: AppendInput['scope'],
  orgId: string,
): Promise<AppendInput[]> {
  const open = await openRepoConflictItem(tx, orgId, repo.repoId);
  return repoConflictItemEvents(open, scope, repo, {
    kind: 'escalation',
    subkind: DESK_SUBKIND.conflictUnresolved,
    title: `${repo.name}: ${wb} and its remote conflict`,
    body: `Routine repository housekeeping could not combine ${wb} with its remote and forced nothing.\n\n${detail}\n\nThere is no DevOps engineer for this organization on that computer, so nobody was asked. Someone has to combine them in ${repo.localPath}; the next routine run syncs again once it is resolved.`,
    pinned: true,
  });
}
