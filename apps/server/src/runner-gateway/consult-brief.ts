import { randomUUID } from 'node:crypto';
import {
  type AgentRuntimeSpec,
  CONSULT_SHIFT_MAX_MINUTES,
  type ConsultationPart,
  type ConsultShift,
  groupTurnCap,
  mentionToolsFor,
  type ServerToRunnerOf,
  type ShiftBrief,
  type WorktreeSpec,
} from '@aom/shared';
import { effectiveAgentSkills } from '../capabilities/agent-skills.ts';
import { loadRole } from '../catalogue/loader.ts';
import { consultationLimits, consultContextProject } from '../commands/consultations.ts';
import { graphScopeFor } from '../commands/graph.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { standingOrdersFor } from '../queries/ledger.ts';
import { accountOf, agentSpecFor, briefAgent, shiftVaults } from './brief.ts';
import { projectReadRepos, referenceReadRepos } from './read-repos.ts';

type ShiftStartPayload = Omit<ServerToRunnerOf<'shift.start'>, 'v' | 'id' | 'type' | 'ts'>;

/**
 * The answering agent's spec, cut to reading in what is sent (not only in the prompt), like a read-only @mention: the
 * read tools only, no writable paths, no commits, no browser, no MCP servers, no web, no delegation. `readOrgRepos` stays
 * only when the role has it (the architect). The spec is only ever narrowed from the role, never widened.
 */
export function consultAgentSpec(spec: AgentRuntimeSpec): AgentRuntimeSpec {
  const {
    mcpServers: _mcp,
    delegation: _delegation,
    ...rest
  } = spec as AgentRuntimeSpec & {
    mcpServers?: unknown;
    delegation?: unknown;
  };
  return {
    ...(rest as AgentRuntimeSpec),
    permissions: {
      ...spec.permissions,
      allowedTools: mentionToolsFor(spec.permissions.allowedTools, { work: false }),
      writableGlobs: [],
      mayCommit: false,
      browser: false,
      readOrgRepos: spec.permissions.readOrgRepos === true,
    },
  };
}

/** A group or file-order consultation: who takes part, the turns left for the whole group and the current proposal. */
async function groupOf(ctx: Ctx, c: Row): Promise<Pick<ConsultShift, 'group'>> {
  if (c.kind !== 'group' && c.kind !== 'order') return {};
  const members = await rows(
    ctx.pool,
    `SELECT a.id, a.name, ca.stance FROM consultation_answerers ca JOIN agents a ON a.id = ca.agent_id
      WHERE ca.consultation_id=$1 ORDER BY ca.position`,
    [c.id],
  );
  const proposal = c.proposal as {
    kind?: string;
    text?: string;
    order?: { first: string; after: string };
  } | null;
  const cap = groupTurnCap(Number(c.max_rounds), members.length);
  return {
    group: {
      participants: members.map((m) => String(m.name)),
      turnsLeft: Math.max(0, cap - Number(c.rounds_used)),
      proposal: proposal?.text
        ? `(${proposal.kind ?? 'answer'}) ${proposal.text}${proposal.order ? ` [order: ${proposal.order.first} first, then ${proposal.order.after}]` : ''}`.slice(
            0,
            2400,
          )
        : null,
      agreed: members
        .filter((m) => (m.stance as { agree?: boolean } | null)?.agree === true)
        .map((m) => String(m.name)),
    },
  };
}

/**
 * The `shift.start` of a consult shift (docs/investigations/GWP-614-*.md 4.2): a read-only checkout of the subject branch
 * (or the project's working branch), the project's other repositories to read, the vaults read-only, no claim on any
 * card, and the consultation with every turn (each part keeps its kind, so outside text stays marked as untrusted).
 */
export async function buildConsultShiftStart(
  ctx: Ctx,
  consultationId: string,
  shiftId: string,
): Promise<ShiftStartPayload | null> {
  const c = await one(ctx.pool, 'SELECT * FROM consultations WHERE id=$1', [consultationId]);
  const shift = await one(ctx.pool, 'SELECT * FROM shifts WHERE id=$1', [shiftId]);
  if (!c || !shift) return null;
  const agent = await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [shift.agent_id]);
  if (!agent) return null;
  const role = await loadRole(ctx.pool, agent.org_id, agent.role_key, agent.role_version);
  // Only a project the answering agent may see gives the shift its repositories, vault and standing orders.
  const project = await consultContextProject(ctx.pool, c.org_id, c.project_id, agent.id);
  if (!role || !project) return null;
  const card = c.card_id
    ? await one(ctx.pool, 'SELECT id, ref, title, fields, branch_name FROM cards WHERE id=$1', [c.card_id])
    : undefined;
  const asker = await one(ctx.pool, 'SELECT name, role_key FROM agents WHERE id=$1', [c.asker_agent_id]);
  const turns = await rows(
    ctx.pool,
    `SELECT t.round, t.role, t.kind, t.parts, a.name AS author FROM consultation_turns t
       LEFT JOIN agents a ON a.id = t.author_agent_id
      WHERE t.consultation_id=$1 ORDER BY t.event_seq`,
    [consultationId],
  );
  const question = turns.find((t) => t.kind === 'question');
  const limits = await consultationLimits(ctx.pool, c.org_id);
  const now = ctx.clock.now();
  const minutesLeft = Math.max(1, Math.floor((new Date(c.deadline_at).getTime() - now.getTime()) / 60_000));
  const maxShiftMinutes = Math.min(CONSULT_SHIFT_MAX_MINUTES, minutesLeft);
  const branch =
    (c.branch as string | null) ??
    (card?.branch_name as string | null | undefined) ??
    (project.working_branch as string | null) ??
    'main';
  const consultation: ConsultShift = {
    id: consultationId,
    question: (question?.parts ?? []) as ConsultationPart[],
    turns: turns
      .filter((t) => t !== question)
      .map((t) => ({
        round: Number(t.round),
        role: t.role,
        kind: t.kind,
        author: (t.author as string | null) ?? 'an agent',
        parts: t.parts as ConsultationPart[],
      })),
    askedBy: asker ? `${asker.name} (${asker.role_key})` : 'a colleague',
    subject: {
      project: project.key as string,
      ...(card ? { card: `${card.ref} ${card.title}` } : {}),
      branch,
    },
    deadlineAt: new Date(c.deadline_at).toISOString(),
    roundsLeft: Math.max(0, Number(c.max_rounds) - Number(c.rounds_used)),
    depth: Number(c.depth),
    maxDepth: limits.maxDepth,
    slots: limits.slotsPerWorkstation,
    ...(await groupOf(ctx, c)),
  };
  const repos = await projectReadRepos(ctx.pool, project.id);
  const own = repos[0];
  const worktree: WorktreeSpec | null = own
    ? {
        mode: 'readonly',
        repoId: own.repoId,
        remoteUrlNormalized: own.remoteUrlNormalized ?? '',
        baseBranch: branch,
        branchName: branch,
      }
    : null;
  const readRepos = [...repos.slice(1), ...(await referenceReadRepos(ctx.pool, project.id))];
  const brief: ShiftBrief = {
    shift: {
      id: shiftId,
      kind: 'consult',
      stage: 'consult',
      stageLabel: 'Consultation',
      doneCriteria:
        'The question is answered (advice only), decided, asked back once, or ended with no answer and the reason.',
      outcomes: [],
      maxShiftMinutes,
    },
    agent: briefAgent(agent),
    card: {
      id: (card?.id as string | undefined) ?? consultationId,
      ref: (card?.ref as string | undefined) ?? 'CONSULT',
      title: (card?.title as string | undefined) ?? 'Consultation',
      cardType: 'support',
      fields: {},
      riskTier: null,
      reworkRound: 0,
      completionAction: null,
      docsNeeded: false,
      dependencies: [],
    },
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      workingBranch: project.working_branch ?? 'main',
      e2eGlobs: [],
      architecturalGlobs: [],
    },
    role: {
      key: role.definition.key,
      name: role.definition.name,
      instructions: role.definition.instructions,
      coreRules: role.definition.coreRules,
      skills: await effectiveAgentSkills(ctx.pool, agent),
    },
    handoffs: [],
    reviewComments: [],
    thread: [],
    standingOrders: await standingOrdersFor(ctx.pool, project.org_id, project.id),
    ledger: [],
  };
  return {
    shiftId,
    claimId: randomUUID(),
    kind: 'consult',
    agent: consultAgentSpec(await agentSpecFor(ctx, agent)),
    brief,
    worktree,
    prepare: { rebase: false },
    maxShiftMinutes,
    ...accountOf(shift),
    consultation,
    ...(readRepos.length > 0 ? { readRepos } : {}),
    ...(await shiftVaults(ctx, agent, project.id)),
    ...(await graphScopeFor(ctx, project.id, card?.id as string | undefined).then((graph) =>
      graph ? { graph } : {},
    )),
  };
}
