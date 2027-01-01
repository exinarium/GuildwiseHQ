import {
  type AgentRuntimeSpec,
  baseCommitNote,
  getBuiltinRole,
  firstMessage,
  getBuiltinWorkflow,
  PROTOCOL_VERSION,
  type RoleDefinition,
  type ServerToRunnerOf,
  type ShiftBrief,
  ShiftBriefSchema,
  type ShiftNote,
  ShiftStartSchema,
  splitShiftInstructions,
} from '@aom/shared';
import { isReadOnlyWorktreeRole, READ_ONLY_WORKTREE_NOTE } from '../../adapters/claude-policy.ts';
import { shiftTexts } from '../../devops/requests.ts';

type ShiftStartMsg = ServerToRunnerOf<'shift.start'>;

/** The neutral project every card-review sample belongs to: no case id, category or set name anywhere. */
export const BENCH_CARD_PROJECT = {
  id: '00000000-0000-4000-8000-00000000b001',
  key: 'SHOP',
  name: 'Shop',
  workingBranch: 'main',
  branchPrefix: 'shop/',
} as const;
export const BENCH_CARD_AGENT = {
  id: '00000000-0000-4000-8000-00000000c001',
  name: 'Morgan',
  builder: 'Riley',
} as const;
const BENCH_CARD_ID = '00000000-0000-4000-8000-00000000c002';
const BENCH_REPO_ID = '00000000-0000-4000-8000-00000000b002';
const BENCH_CLAIM_ID = '00000000-0000-4000-8000-00000000c003';

export interface ParsedCard {
  title: string;
  description: string;
  criteria: string[];
}

/** The title, description and acceptance criteria of a case's card.md (`# `, `## Description`, `- [ ] ` items). */
export function parseCard(text: string): ParsedCard {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const titleLine = lines.find((l) => l.startsWith('# '));
  if (!titleLine) throw new Error('card.md has no "# <title>" line');
  const section = (name: string): string[] | null => {
    const at = lines.findIndex((l) => l.trim().toLowerCase() === `## ${name}`);
    if (at < 0) return null;
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => l.startsWith('## '));
    return end < 0 ? rest : rest.slice(0, end);
  };
  const desc = section('description');
  const ac = section('acceptance criteria');
  if (!desc) throw new Error('card.md has no "## Description" section');
  if (!ac) throw new Error('card.md has no "## Acceptance criteria" section');
  const description = desc.join('\n').trim();
  const criteria = ac.filter((l) => /^- \[[ x]\] /.test(l)).map((l) => l.replace(/^- \[[ x]\] /, '').trim());
  if (!description) throw new Error('card.md has an empty description');
  if (criteria.length === 0) throw new Error('card.md has no "- [ ]" acceptance criteria');
  return { title: titleLine.slice(2).trim(), description, criteria };
}

/** The visible card ref of a case: `SHOP-<n>`, n from the case's opaque name. */
export const cardRefOf = (opaque: string): string =>
  `${BENCH_CARD_PROJECT.key}-${(Number.parseInt(opaque.slice(0, 4), 16) % 900) + 100}`;

const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');

/** The card branch of a case, the way the board names one. */
export const cardBranchOf = (ref: string, title: string): string =>
  `${BENCH_CARD_PROJECT.branchPrefix}${ref.toLowerCase()}-${slug(title)}`;

/** The visible-test run recorded at staging, as the builder's evidence. */
export interface CardEvidence {
  command: string;
  status: 'passed' | 'failed';
  result: string;
}

export interface CardBriefInput {
  ref: string;
  card: ParsedCard;
  headSha: string;
  evidence: CardEvidence;
  runId: string;
  /** ISO time of the brief (handoff and evidence times). */
  at: string;
  /** Test-only: another reviewer role (the fingerprint test). Default: the built-in reviewer. */
  role?: RoleDefinition;
}

/** The built-in `code` workflow's Review stage, as the server puts it in a brief. */
export function reviewStage(): Omit<ShiftBrief['shift'], 'id' | 'kind'> {
  const wf = getBuiltinWorkflow('code');
  const stage = wf?.stages.find((s) => s.id === 'review');
  if (!stage) throw new Error('the built-in code workflow has no review stage');
  return {
    stage: stage.id,
    stageLabel: stage.label,
    doneCriteria: stage.doneCriteria || 'The work for this step is complete.',
    outcomes: stage.outcomes.map((o) => ({ id: o.id, label: o.label, kind: o.kind, data: o.data })),
    maxShiftMinutes: stage.maxShiftMinutes,
  };
}

export function reviewerRole(): RoleDefinition {
  const role = getBuiltinRole('reviewer');
  if (!role) throw new Error('no built-in reviewer role');
  return role;
}

/** The brief of a card Review shift over one case, built from the production workflow stage and reviewer role. */
export function buildCardReviewBrief(i: CardBriefInput): ShiftBrief {
  const role = i.role ?? reviewerRole();
  const passed = i.evidence.status === 'passed';
  return ShiftBriefSchema.parse({
    shift: { id: i.runId, kind: 'card', ...reviewStage() },
    agent: { id: BENCH_CARD_AGENT.id, name: BENCH_CARD_AGENT.name, seniority: 'senior' },
    card: {
      id: BENCH_CARD_ID,
      ref: i.ref,
      title: i.card.title,
      cardType: 'feature',
      fields: { context: i.card.description, acceptanceCriteria: i.card.criteria },
      riskTier: 'small',
      reworkRound: 0,
      completionAction: 'merge',
      docsNeeded: false,
      designNeeded: false,
      dependencies: [],
    },
    project: {
      id: BENCH_CARD_PROJECT.id,
      key: BENCH_CARD_PROJECT.key,
      name: BENCH_CARD_PROJECT.name,
      workingBranch: BENCH_CARD_PROJECT.workingBranch,
      branchPrefix: BENCH_CARD_PROJECT.branchPrefix,
      e2eGlobs: [],
      architecturalGlobs: [],
    },
    role: {
      key: role.key,
      name: role.name,
      instructions: role.instructions,
      coreRules: role.coreRules,
      skills: [],
    },
    handoffs: [
      {
        stage: 'build',
        agentName: BENCH_CARD_AGENT.builder,
        outcome: 'handoff',
        note: passed
          ? 'Implemented the card on the branch; the unit tests pass (see the build evidence).'
          : 'Implemented the card on the branch; the unit test run did not pass (see the build evidence).',
        at: i.at,
      },
    ],
    buildEvidence: {
      sha: i.headSha,
      commands: [{ kind: 'test', ...i.evidence }],
      at: i.at,
    },
    reviewComments: [],
    thread: [],
    standingOrders: [],
    ledger: [],
  });
}

export interface CardShiftInput {
  brief: ShiftBrief;
  branch: string;
  agent: AgentRuntimeSpec;
  at: string;
}

/** The `shift.start` message a runner would receive for this brief (checked with the production schema). */
export function cardShiftStart(i: CardShiftInput): ShiftStartMsg {
  return ShiftStartSchema.parse({
    v: PROTOCOL_VERSION,
    id: i.brief.shift.id,
    type: 'shift.start',
    ts: i.at,
    shiftId: i.brief.shift.id,
    claimId: BENCH_CLAIM_ID,
    kind: 'card',
    agent: i.agent,
    brief: i.brief,
    worktree: {
      mode: 'reuse',
      repoId: BENCH_REPO_ID,
      remoteUrlNormalized: 'git.example.com/shop/shop',
      baseBranch: BENCH_CARD_PROJECT.workingBranch,
      branchName: i.branch,
    },
    prepare: { rebase: false },
    maxShiftMinutes: i.brief.shift.maxShiftMinutes,
  });
}

/** The reviewer's agent spec: the built-in reviewer role's permissions, as on the board. */
export function cardReviewAgent(o: {
  agentId: string;
  runtime: string;
  model: string;
  role?: RoleDefinition;
}): AgentRuntimeSpec {
  const role = o.role ?? reviewerRole();
  return {
    agentId: o.agentId,
    name: BENCH_CARD_AGENT.name,
    roleKey: role.key,
    seniority: 'senior',
    runtime: o.runtime,
    model: o.model,
    effort: role.defaultModel?.effort ?? 'high',
    skills: [],
    permissions: role.permissions,
    isDevops: false,
  };
}

/**
 * The instructions and the prompt of the card Review shift, in the supervisor's order: `shiftTexts`, split into the
 * role's fixed block and the per-shift notes, the read-only worktree note of a no-edit role in the block, and the notes
 * (identity, outcomes, time limit, base commit) as `# This shift` at the start of the first message.
 */
export function cardReviewTexts(
  msg: ShiftStartMsg,
  baseSha: string,
): { instructions: string; prompt: string } {
  const texts = shiftTexts(msg, msg.brief);
  const split = splitShiftInstructions(texts.instructions, texts.prompt);
  const notes: ShiftNote[] = [
    ...split.notes,
    ...texts.notes,
    { key: 'base_commit', text: baseCommitNote(baseSha, BENCH_CARD_PROJECT.workingBranch) },
  ];
  let instructions = split.instructions;
  if (isReadOnlyWorktreeRole(msg.agent.permissions)) instructions += `\n${READ_ONLY_WORKTREE_NOTE}\n`;
  return { instructions, prompt: firstMessage(notes, texts.prompt) };
}
