import { randomUUID } from 'node:crypto';
import {
  AFFINITY_HOURS,
  AgentPermissionsSchema,
  type AgentRuntimeSpec,
  ASSISTANT_PACK_CHECK_NAME,
  allowedOutcomes,
  briefE2eChanges,
  CHECKS_MAX,
  CHECKS_POLICY_CAPABILITY,
  type CheckEvidence,
  checkSuites,
  DESIGN_REVIEW_AGENT_OUTCOMES,
  DESIGN_REVIEW_STAGE,
  DESK_SUBKIND,
  DEVOPS_RECHECK_AFTER_MS,
  type DesignApprovalDoc,
  type DesignReviewBrief,
  type DesignSendBack,
  DevOpsAccessSchema,
  type DevopsShift,
  designReviewBrief,
  designSendBackComments,
  devopsBriefOutcomes,
  type ExplicitRoute,
  effectiveFeatures,
  excludedUnitSuites,
  getStage,
  highRiskSummary,
  type InvestigationLocation,
  isBriefWorkflowKey,
  isBusinessCardType,
  isHandoffCheckRole,
  isSuiteCard,
  type LocalTestService,
  LocalTestServicesSchema,
  type ModelRoute,
  type PackAgentBrief,
  type PackPersonaRef,
  packAgentBriefOf,
  type ReadRepo,
  RegressionScopeReportSchema,
  type RepairCheck,
  type RepairRequest,
  RepairRequestSchema,
  regressionUnitSuites,
  renderExcludedSection,
  renderOrgText,
  renderUntrusted,
  resolveReportTarget,
  type Seniority,
  type ServerToRunnerOf,
  type ShiftBrief,
  type SuiteJobSummary,
  scrubRemoteUrl,
  shiftModelFor,
  streamId,
  unfinishedAcceptedNote,
  unfinishedSuites,
  unitSuites,
  VAULT_UNAVAILABLE_NOTE,
  verdictKindOf,
  type WorktreeSpec,
  workReference,
} from '@aom/shared';
import { bootstrapBriefFor } from '../bootstrap/devops-help.ts';
import { effectiveAgentSkills } from '../capabilities/agent-skills.ts';
import { loadRole, loadWorkflowById } from '../catalogue/loader.ts';
import { briefAttachments } from '../commands/card-attachments.ts';
import { workflowView } from '../commands/cards.ts';
import { SYSTEM_ACTOR } from '../commands/common.ts';
import { effectiveCompletionAction } from '../commands/completion.ts';
import { continueAllowedAt } from '../commands/continue.ts';
import { projectWaivesMergeApproval } from '../commands/devops-routing.ts';
import { e2eChangesOf } from '../commands/e2e-changes.ts';
import { scoutCandidates, seenUrls, tasteSeedFor } from '../commands/feeds.ts';
import { graphScopeFor } from '../commands/graph.ts';
import { runnerHasChecksPolicy } from '../commands/handoff-checks.ts';
import { integrationTestsOf } from '../commands/integration-tests.ts';
import { grantedMcpServers } from '../commands/mcp-servers.ts';
import { effectiveScope } from '../commands/regression-scope.ts';
import { riskOf } from '../commands/review-risk.ts';
import { runBriefFor } from '../commands/runs.ts';
import { scanBriefFor } from '../commands/setup-proposals.ts';
import { finalSuiteJobOf } from '../commands/suite-jobs.ts';
import { shiftEnvironmentFor } from '../commands/test-environments.ts';
import { type CardVault, projectHasVault, vaultForProject, vaultsForCard } from '../commands/vaults.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { ClaimResult } from '../dispatcher/claim.ts';
import { dependencyStates } from '../dispatcher/dependencies.ts';
import { isGated } from '../governance/gates.ts';
import { isPlatformProject } from '../platform-team/settings.ts';
import { cardConsultations } from '../queries/consultations.ts';
import { cardLedgerEntries, standingOrdersFor } from '../queries/ledger.ts';
import { reviewSettingsOf } from '../queries/misc.ts';
import { routeSpec, workstationRouteContext } from '../workstations/model-route.ts';
import { orgReadRepos, referenceReadRepos } from './read-repos.ts';
import { localReadRepos } from './workstation-repos.ts';

type ShiftStartPayload = Omit<ServerToRunnerOf<'shift.start'>, 'v' | 'id' | 'type' | 'ts'>;

/**
 * Build ahead: the stack part of the worktree spec. `mergeOnto` goes to the runner only when it is a commit of the base
 * card (the trusted base of the builder end-to-end rule in its conflict build); a merge of the working branch is
 * already trusted through origin's tips, so `'working'` is never sent.
 */
export function worktreeStackOf(stack: {
  baseCardRef: string;
  baseBranch: string;
  baseSha: string;
  mergeOnto?: string;
}): NonNullable<WorktreeSpec['stack']> {
  return {
    baseCardRef: stack.baseCardRef,
    baseBranch: stack.baseBranch,
    baseSha: stack.baseSha,
    ...(stack.mergeOnto && /^[0-9a-f]{40,64}$/.test(stack.mergeOnto) ? { mergeOnto: stack.mergeOnto } : {}),
  };
}

/** The card's work reference for the brief: its intake ticket key when it came from a client ticket, else its ref. */
export function briefWorkRef(card: Row): { workRef: string; isClientRef: boolean } {
  const wr = workReference({ ref: card.ref as string, fields: card.fields });
  return { workRef: wr.ref, isClientRef: wr.isClientRef };
}

export function agentSpec(a: Row): AgentRuntimeSpec {
  return {
    agentId: a.id,
    name: a.name,
    roleKey: a.role_key,
    seniority: a.seniority,
    runtime: a.runtime,
    model: a.model,
    effort: a.effort ?? undefined,
    skills: a.skills,
    permissions: AgentPermissionsSchema.parse(a.permissions),
    isDevops: a.is_devops,
    ...packAgentOf(a),
  };
}

/**
 * The agent as it works a card shift: a stand-in shift (`shifts.acting_role`: nobody of the stage's role is on the
 * project) works as that role, with its instructions and its default permissions, still limited to the agent's own
 * repositories and risk tiers. Every other shift: the agent row as it is.
 */
export async function actingAgentRow(db: Queryable, shift: Row | null | undefined, agent: Row): Promise<Row> {
  const acting = shift?.acting_role as string | null | undefined;
  if (!acting || acting === agent.role_key) return agent;
  const role = await loadRole(db, agent.org_id as string, acting);
  if (!role) return agent;
  const own = AgentPermissionsSchema.parse(agent.permissions);
  return {
    ...agent,
    role_key: acting,
    role_version: role.version,
    permissions: { ...role.definition.permissions, repoIds: own.repoIds, riskTiers: own.riskTiers },
  };
}

/** `{packAgent}` for an agent hired onto a seat as a pack agent (what its instructions say it works as), else nothing. */
export function packAgentOf(a: Row): { packAgent?: PackAgentBrief } {
  const p = a.pack_persona as PackPersonaRef | null | undefined;
  return p ? { packAgent: packAgentBriefOf(p) } : {};
}

/** The `agent` of a shift brief. */
export const briefAgent = (a: Row) => ({
  id: a.id as string,
  name: a.name as string,
  seniority: a.seniority as Seniority,
  ...packAgentOf(a),
});

/**
 * The agent as its runner sees it: its skills with the ones its role's extension adds (the runner builds the capability index
 * and the runtime's skills folder from this list, in shifts and chats alike), and `browser` off when the organization has
 * the browser-tools feature switched off.
 */
export async function agentSpecFor(
  ctx: Ctx,
  a: Row,
  opts: { explicit?: ExplicitRoute | null; own?: ModelRoute } = {},
): Promise<AgentRuntimeSpec> {
  // The model it runs on: its own (or the caller's own route), a card or chat choice, and the workstation's switch (GWP-462).
  const route = await workstationRouteContext(ctx.pool, a.workstation_id as string | null);
  let spec: AgentRuntimeSpec = routeSpec(
    { ...agentSpec(a), skills: await effectiveAgentSkills(ctx.pool, a) },
    opts.explicit ?? null,
    { ...route, orgId: (a.org_id as string | null) ?? null },
    ctx.clock.now(),
    opts.own,
  );
  // S-B1 gate `pack_scripts`: the runner asks the server before it hands this agent a pack script.
  if (await isGated(ctx.pool, a.id, 'pack_scripts')) spec = { ...spec, packScriptsGated: true };
  if (!spec.permissions.browser) return spec;
  const org = await one(ctx.pool, 'SELECT plan, features FROM organizations WHERE id=$1', [a.org_id]);
  if (org && !effectiveFeatures(org.plan, org.features).browserTools)
    return { ...spec, permissions: { ...spec.permissions, browser: false } };
  return spec;
}

/** The model a card was raised to (`CardModelRaised`), or null. */
async function cardModelOverride(
  ctx: Ctx,
  cardId: string,
): Promise<{ model: string; effort?: string; runtime?: string } | null> {
  const r = await one(ctx.pool, 'SELECT model_override FROM cards WHERE id=$1', [cardId]);
  return (r?.model_override as { model: string; effort?: string; runtime?: string } | null) ?? null;
}

/** The card's own model choice wins over the agent's, when it is meant for the agent's runtime. */
export function withCardModel(
  spec: AgentRuntimeSpec,
  o: { model: string; effort?: string; runtime?: string } | null,
): AgentRuntimeSpec {
  if (!o || (o.runtime && o.runtime !== spec.runtime)) return spec;
  return { ...spec, model: shiftModelFor(spec.runtime, spec.model, o), effort: o.effort ?? spec.effort };
}

/** Name of the person who last sent the card back from manual QA (null: it was never sent back). */
async function qaSentBackBy(db: Queryable, card: Row): Promise<string | null> {
  const by = card.qa?.lastSendBack?.by as string | undefined;
  if (!by) return null;
  return (await one(db, 'SELECT display_name FROM users WHERE id=$1', [by]))?.display_name ?? 'the tester';
}

/** The newest test failure that sent the card back to Build (GWP-214): the tester's name, the rework note and when. */
async function lastTestRework(
  db: Queryable,
  cardId: string,
): Promise<{ name: string; comment: string; at: string } | null> {
  const ev = await one(
    db,
    `SELECT payload, created_at FROM events WHERE stream_id=$1 AND type='TestFailed' AND payload->>'rework'='true'
      ORDER BY seq DESC LIMIT 1`,
    [streamId.card(cardId)],
  );
  if (!ev) return null;
  const p = ev.payload as { testerAgentId?: string; reworkNote?: string; summary?: string };
  const tester = p.testerAgentId
    ? (await one(db, 'SELECT name FROM agents WHERE id=$1', [p.testerAgentId]))?.name
    : undefined;
  return {
    name: `${tester ?? 'the tester'} (Test: tests failed)`,
    comment: p.reworkNote ?? p.summary ?? 'The tests failed.',
    at: new Date(ev.created_at).toISOString(),
  };
}

/**
 * The latest send back by a person, from manual QA or an approval step: who, what and when (null: none). Both are
 * person grants in `personGrantSinceLastBuild` (commands/stop-loss.ts); keep the two in step.
 */
async function personSendBack(
  db: Queryable,
  card: Row,
): Promise<{ name: string; comment: string; at: string; criteriaMissed?: string[] } | null> {
  const found: Array<{ by: string; comment: string; at: string; label: string; design?: DesignSendBack }> =
    [];
  const qa = card.qa?.lastSendBack as { by: string; comment: string; at: string } | undefined;
  if (qa) found.push({ ...qa, label: 'manual QA' });
  const ap = card.approval?.lastSendBack as { by: string; comment: string; at: string } | undefined;
  if (ap) found.push({ ...ap, label: 'approval' });
  // code v9: a design sent back by the reviewing architect or Ada, for the designer revising it (an agent, not a person:
  // `personGrantSinceLastBuild` does not count it).
  const da = card.design_approval as DesignApprovalDoc | null | undefined;
  if (da?.state === 'sent_back' && da.lastSendBack && String(card.stage).startsWith('investigate'))
    found.push({
      by: da.lastSendBack.agentId,
      comment: '',
      at: da.lastSendBack.at,
      label: 'design',
      design: da.lastSendBack,
    });
  const last = found.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())[0];
  if (!last) return null;
  if (last.design) {
    const c = designSendBackComments(last.design);
    return { name: c.reviewer, comment: c.comments, at: last.at, criteriaMissed: last.design.criteriaMissed };
  }
  const name = (await one(db, 'SELECT display_name FROM users WHERE id=$1', [last.by]))?.display_name;
  return { name: `${name ?? 'the approver'} (${last.label})`, comment: last.comment, at: last.at };
}

/**
 * What the builder must address: the latest "request changes" of a reviewer, or, when the card was sent back from manual
 * QA after that, the tester's comment (shown as a review comment).
 */
function reviewCommentsOf(
  lastChanges: Row | undefined,
  card: Row,
  sb: { name: string; comment: string; at: string; criteriaMissed?: string[] } | null,
  testRework: { name: string; comment: string; at: string } | null = null,
): ShiftBrief['reviewComments'] {
  // The newest of the three wins (a test failure after the last review rejection is what the builder must address).
  const newest = (a: string | Date) => new Date(a).getTime();
  if (
    testRework &&
    (!lastChanges || newest(testRework.at) > newest(lastChanges.created_at)) &&
    (!sb || newest(testRework.at) > newest(sb.at))
  )
    return [
      {
        reviewerName: testRework.name,
        reasons: ['test_failed'],
        criteriaMissed: [],
        comments: testRework.comment,
        at: iso(testRework.at) as string,
      },
    ];
  if (sb && (!lastChanges || new Date(sb.at) > new Date(lastChanges.created_at)))
    return [
      {
        reviewerName: sb.name,
        reasons: [],
        criteriaMissed: sb.criteriaMissed ?? [],
        comments: sb.comment,
        at: iso(sb.at) as string,
      },
    ];
  return lastChanges
    ? [
        {
          reviewerName: lastChanges.agent_name ?? 'reviewer',
          reasons: lastChanges.data?.reasons ?? [],
          criteriaMissed: lastChanges.data?.criteriaMissed ?? [],
          comments: lastChanges.note,
          at: iso(lastChanges.created_at) as string,
        },
      ]
    : [];
}

/** What a prompt carries of the card thread: the last 3 messages within 3 KB (`aom thread read` still reads 30). */
export const THREAD_MAX_MESSAGES = 3;
export const THREAD_MAX_BYTES = 3072;

/** Owner and Ada notes since the stage last ran: each in full up to 4 KB, the whole section within 12 KB. */
export const OWNER_NOTE_MAX_BYTES = 4096;
export const OWNER_NOTES_MAX_BYTES = 12288;
/** What `aom thread read` returns: the newest messages of the card thread, bodies in full. */
export const THREAD_READ_MAX_MESSAGES = 200;

/** Pure: keeps the newest messages that fit the byte budget (input oldest first, output oldest first); long bodies are cut. */
export function capThread<T extends { body?: unknown }>(
  oldestFirst: T[],
  full = false,
): (T & { cut?: boolean })[] {
  if (full) return oldestFirst;
  const out: (T & { cut?: boolean })[] = [];
  let bytes = 0;
  for (const m of [...oldestFirst].reverse().slice(0, THREAD_MAX_MESSAGES)) {
    const room = THREAD_MAX_BYTES - bytes;
    if (room <= 0) break;
    const text = String(m.body ?? '');
    const cut = Buffer.byteLength(text) > room;
    const body = cut ? `${text.slice(0, Math.max(0, room - 3))}...` : text;
    bytes += Buffer.byteLength(body);
    out.unshift({ ...m, body, ...(cut ? { cut: true } : {}) });
  }
  return out;
}

export interface OwnerNote {
  authorName: string;
  role: 'owner' | 'ada';
  body: string;
  at: string;
  cut?: boolean;
}

/** Cuts text to at most `maxBytes` UTF-8 bytes without splitting a character. */
function cutBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * Pure: each note cut at OWNER_NOTE_MAX_BYTES, then the newest contiguous run that fits OWNER_NOTES_MAX_BYTES (input and
 * output oldest first). `omitted` counts the older notes left out.
 */
export function capOwnerNotes<T extends OwnerNote>(oldestFirst: T[]): { notes: T[]; omitted: number } {
  const cutNotes = oldestFirst.map((n) => {
    const body = cutBytes(n.body, OWNER_NOTE_MAX_BYTES);
    return body === n.body ? n : { ...n, body, cut: true };
  });
  const kept: T[] = [];
  let bytes = 0;
  for (const n of [...cutNotes].reverse()) {
    const size = Buffer.byteLength(n.body);
    if (bytes + size > OWNER_NOTES_MAX_BYTES) break;
    bytes += size;
    kept.unshift(n);
  }
  return { notes: kept, omitted: cutNotes.length - kept.length };
}

/**
 * The start of the window of owner/Ada notes for a card shift: null when the stage never handed off (every note on the
 * card counts), else the earliest of the stage's last handoff, the previous shift start and the previous shift of the
 * same stage start (a note written while a shift ran never reached that shift's own brief).
 */
export async function ownerNotesSince(
  db: Queryable,
  cardId: string,
  shift: Row,
  stageId: string,
  handoffs: Row[],
): Promise<Date | null> {
  const last = [...handoffs].reverse().find((h) => h.stage === stageId);
  if (!last) return null;
  const startedAt = shift.started_at ?? new Date();
  const prev = await one(
    db,
    `SELECT started_at FROM shifts WHERE card_id=$1 AND kind='card' AND id<>$2 AND started_at < $3
      ORDER BY started_at DESC LIMIT 1`,
    [cardId, shift.id, startedAt],
  );
  const prevSame = await one(
    db,
    `SELECT started_at FROM shifts WHERE card_id=$1 AND kind='card' AND id<>$2 AND started_at < $3 AND stage=$4
      ORDER BY started_at DESC LIMIT 1`,
    [cardId, shift.id, startedAt, stageId],
  );
  const times = [last.created_at, prev?.started_at, prevSame?.started_at]
    .filter((t) => t != null)
    .map((t) => new Date(t as string | Date));
  return new Date(Math.min(...times.map((t) => t.getTime())));
}

/** True when a stored message row carries any outside mark (e-mail, API key, webhook): never an owner note. */
function fromOutside(data: unknown): boolean {
  const d = data as { source?: unknown; outside?: unknown; untrusted?: unknown } | null | undefined;
  return outsideLabelOf(data) !== null || Boolean(d?.outside) || Boolean(d?.source) || d?.untrusted === true;
}

/**
 * Comments by the project owner, an organisation Owner/Admin (never an operator user) or the CEO agent (Ada) after
 * `since`, oldest first. Decided by the stored author and the message's marks, never by name or text.
 */
export async function ownerNotesOf(
  db: Queryable,
  card: Row,
  since: Date | null,
): Promise<(OwnerNote & { id: string })[]> {
  const found = await rows(
    db,
    `SELECT m.id, m.body, m.data, m.created_at, m.author_kind, u.display_name AS user_name, a.name AS agent_name
       FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id=$1 AND m.kind='comment'
        AND ($2::timestamptz IS NULL OR m.created_at > $2)
        AND (
          (m.author_kind='user' AND u.kind IS DISTINCT FROM 'operator' AND (
             EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=$3 AND pm.user_id=m.author_user_id
                       AND pm.status='active' AND pm.role='owner')
             OR EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=$4 AND om.user_id=m.author_user_id
                       AND om.status='active' AND om.role IN ('owner','admin'))))
          OR (m.author_kind='agent' AND a.role_key='ceo' AND a.org_id=$4))
      ORDER BY m.created_at, m.event_seq`,
    [card.id, since, card.project_id, card.org_id],
  );
  return found
    .filter((m) => !fromOutside(m.data))
    .map((m) => ({
      id: m.id as string,
      authorName: (m.user_name ?? m.agent_name ?? 'unknown') as string,
      role: m.author_kind === 'agent' ? ('ada' as const) : ('owner' as const),
      body: m.body as string,
      at: iso(m.created_at) as string,
    }));
}

export async function threadTotalOf(db: Queryable, cardId: string): Promise<number> {
  const r = await one(db, 'SELECT count(*)::int AS n FROM thread_messages WHERE thread_id=$1', [cardId]);
  return Number(r?.n ?? 0);
}

/** A thread row as the brief carries it: outside text (e-mail, API key) is marked, its author name is not trusted. */
export function briefThreadMessage(m: Row) {
  // Replies that came in by e-mail are outside text: their name is not the sender's to choose either. A key's
  // comment is outside text too; its author is the key's operator, named by the owner.
  const label = outsideLabelOf(m.data);
  const outside = label !== null;
  // A Desk answer written through a public API key also names its source.
  const byMail = m.data?.source === 'email';
  const byKey = label !== null && !byMail;
  return {
    authorName: m.data?.source === 'email' ? 'E-mail sender' : (m.user_name ?? m.agent_name ?? 'system'),
    kind: m.kind as string,
    body: m.body as string,
    at: iso(m.created_at) as string,
    ...(outside ? { untrusted: true } : {}),
    ...(byMail ? { untrustedSource: 'email' as const } : {}),
    ...(byKey ? { untrusted: true, untrustedSource: 'api_key' as const } : {}),
  };
}

/** `aom thread read`: the newest messages of the card thread (oldest first), bodies in full, and how many the thread holds. */
export async function readCardThread(db: Queryable, cardId: string) {
  const found = await rows(
    db,
    `SELECT m.*, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id=$1 ORDER BY m.created_at DESC, m.event_seq DESC LIMIT $2`,
    [cardId, THREAD_READ_MAX_MESSAGES],
  );
  return { messages: found.reverse().map(briefThreadMessage), total: await threadTotalOf(db, cardId) };
}

/** The label of an untrusted block for card text written through an API key. */
export const apiKeyLabel = (name: unknown): string =>
  typeof name === 'string' && name.trim() ? `API key "${name.trim().slice(0, 100)}"` : 'API key';

/**
 * The outside mark of a card (webhook payload or API key text): which fields and whether the title, with the label its
 * untrusted block gets. Undefined: the card has no outside text of this kind.
 */
export async function cardUntrustedOf(
  from: Queryable | Ctx,
  cardId: string,
  orgId: string,
): Promise<{ source: string; fields: string[]; title: boolean; label: string } | undefined> {
  const r = await one(
    'pool' in from ? from.pool : from,
    `SELECT u.source, u.fields, u.title, k.name AS key_name FROM card_untrusted u
       LEFT JOIN org_api_keys k ON k.id = u.key_id WHERE u.card_id=$1 AND u.org_id=$2`,
    [cardId, orgId],
  );
  if (!r) return undefined;
  const source = String(r.source);
  return {
    source,
    fields: (r.fields ?? []) as string[],
    title: Boolean(r.title),
    label:
      source === 'api_key' ? apiKeyLabel(r.key_name) : source === 'public_form' ? 'Public form' : 'Webhook',
  };
}

type OutsideCardMark = NonNullable<ShiftBrief['card']['untrusted']>;

/**
 * The mail mark and the key/webhook mark of a card, merged into one: union of fields, title if either, one label naming
 * both. A mail link no longer hides key text. Only one source: that source's mark, unchanged.
 */
export function mergeOutsideMarks(
  mail: { fields: string[]; title: boolean; from?: string | undefined } | undefined,
  other: { fields: string[]; title: boolean; label: string; source: string } | undefined,
): OutsideCardMark | undefined {
  const otherMark = (o: NonNullable<typeof other>): OutsideCardMark => ({
    source: 'email',
    ...(o.source === 'api_key' || o.source === 'public_form'
      ? { label: o.label }
      : { kind: 'webhook' as const }),
    fields: o.fields,
    title: o.title,
  });
  if (!mail && !other) return undefined;
  if (!mail) return otherMark(other as NonNullable<typeof other>);
  const mailMark: OutsideCardMark = {
    source: 'email',
    fields: mail.fields,
    title: mail.title,
    ...(mail.from ? { from: mail.from } : {}),
  };
  if (!other) return mailMark;
  const label = `E-mail${mail.from ? ` from ${mail.from}` : ''} and ${other.label}`;
  return {
    source: 'email',
    label: label.length > 120 ? `${label.slice(0, 117)}...` : label,
    fields: [...new Set([...mail.fields, ...other.fields])],
    title: mail.title || other.title,
  };
}

/** The merged outside mark of a card: its mail link (if any) and its key/webhook mark (if any). */
export async function cardOutsideOf(
  db: Queryable,
  cardId: string,
  orgId: string,
): Promise<OutsideCardMark | undefined> {
  const mail = await one(
    db,
    `SELECT t.untrusted_fields, t.untrusted_title,
            (SELECT from_address FROM mail_messages WHERE thread_id = t.id ORDER BY received_at LIMIT 1) AS from_address
       FROM mail_threads t WHERE t.card_id=$1 AND t.org_id=$2`,
    [cardId, orgId],
  );
  return mergeOutsideMarks(
    mail
      ? {
          fields: (mail.untrusted_fields ?? []) as string[],
          title: Boolean(mail.untrusted_title),
          ...(mail.from_address ? { from: mail.from_address as string } : {}),
        }
      : undefined,
    await cardUntrustedOf(db, cardId, orgId),
  );
}

/** The untrusted label of a thread message whose text came from outside, or null when it did not. */
export function outsideLabelOf(data: unknown): string | null {
  const d = data as { source?: unknown; outside?: { source?: unknown } } | null | undefined;
  if (d?.source === 'email') return 'E-mail reply';
  if (d?.outside?.source === 'api_key') return 'API key comment';
  return null;
}

/** Brief for one card shift: what the agent sees (docs/ARCHITECTURE.md section 11.2, ShiftBrief). */
export async function buildBrief(
  ctx: Ctx,
  shift: Row,
  opts: { vaultAvailable?: boolean; readOnly?: boolean; fullThread?: boolean } = {},
): Promise<ShiftBrief | null> {
  const card = await one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [shift.card_id]);
  const ownAgent = await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [shift.agent_id]);
  if (!card || !ownAgent) return null;
  const agent = await actingAgentRow(ctx.pool, shift, ownAgent);
  const project = (await one(ctx.pool, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
  const wf = await loadWorkflowById(ctx.pool, card.workflow_version_id);
  const stage = wf ? getStage(wf.definition, shift.stage ?? card.stage) : undefined;
  const role = await loadRole(ctx.pool, agent.org_id, agent.role_key, agent.role_version);
  if (!wf || !stage || !role) return null;
  const businessCard = isBusinessCardType(card.card_type);
  const ext = await one(ctx.pool, 'SELECT extensions FROM role_extensions WHERE org_id=$1 AND role_key=$2', [
    agent.org_id,
    agent.role_key,
  ]);

  const handoffs = await rows(
    ctx.pool,
    `SELECT h.*, a.name AS agent_name FROM card_handoffs h LEFT JOIN agents a ON a.id = h.agent_id
      WHERE h.card_id=$1 ORDER BY h.created_at, h.event_seq`,
    [card.id],
  );
  const lastChanges = [...handoffs]
    .reverse()
    .find((h) => h.outcome === 'changes' || h.outcome === 'unsupported');
  // Card shifts only: notes from the owner and Ada get their own section, and are not counted in the last messages.
  const ownerNotes =
    shift.kind === 'card'
      ? capOwnerNotes(
          await ownerNotesOf(
            ctx.pool,
            card,
            await ownerNotesSince(ctx.pool, card.id, shift, stage.id, handoffs),
          ),
        )
      : undefined;
  const shownIds = (ownerNotes?.notes ?? []).map((n) => n.id);
  const thread = await rows(
    ctx.pool,
    `SELECT m.*, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id=$1 AND NOT (m.id = ANY($3::uuid[])) ORDER BY m.created_at DESC, m.event_seq DESC LIMIT $2`,
    [card.id, opts.fullThread ? 30 : THREAD_MAX_MESSAGES, shownIds],
  );
  const deps = await dependencyStates(ctx.pool, card.id);
  const cardLedger = await cardLedgerEntries(ctx.pool, card.id);
  const repo = card.repo_id
    ? await one(ctx.pool, 'SELECT project_path FROM project_repos WHERE id=$1', [card.repo_id])
    : undefined;
  const parent = card.parent_card_id
    ? await one(ctx.pool, 'SELECT ref, title FROM cards WHERE id=$1', [card.parent_card_id])
    : undefined;
  // Text from outside, merged: an inbound e-mail, an incoming webhook or a public API key (a mail link hides none of them).
  const outsideMark = await cardOutsideOf(ctx.pool, card.id, card.org_id);
  const extension = ext?.extensions as
    | { instructions?: string; skills?: string[]; standingOrders?: string[] }
    | undefined;
  const mergedInstr = extension?.instructions;

  return {
    shift: {
      id: shift.id,
      kind: shift.kind,
      stage: stage.id,
      stageLabel: stage.label,
      doneCriteria: stage.doneCriteria,
      // Outcomes guarded by a card flag (handoff vs report) are offered only when they apply to this card.
      // A design reviewer reports approve or send back only (`to_ada` is the server's, `skip` the inactive path).
      outcomes: allowedOutcomes(wf.definition, workflowView(card), stage.id)
        .filter((o) => stage.id !== DESIGN_REVIEW_STAGE || DESIGN_REVIEW_AGENT_OUTCOMES.includes(o.id))
        .map((o) => ({
          id: o.id,
          label: o.label,
          kind: o.kind,
          data: o.data,
          verdict: verdictKindOf(wf.definition, stage.id, o.event),
        })),
      maxShiftMinutes: stage.maxShiftMinutes,
      // A build stage takes `aom continue`: an unfinished shift ends without a question (applyShiftReport).
      ...(continueAllowedAt(stage) ? { continueAllowed: true } : {}),
    },
    agent: briefAgent(agent),
    card: {
      id: card.id,
      ref: card.ref,
      ...briefWorkRef(card),
      title: card.title,
      cardType: card.card_type,
      fields: card.fields,
      riskTier: card.risk_tier,
      reworkRound: card.rework_round,
      completionAction: await effectiveCompletionAction(ctx.pool, card),
      ...(businessCard
        ? {
            // A Brief card prints `context` and `requirements` in their own sections: Details holds the rest.
            fieldLabels: Object.fromEntries(
              wf.definition.customFields
                .filter(
                  (c) =>
                    !isBriefWorkflowKey(wf.definition.key) || !['context', 'requirements'].includes(c.key),
                )
                .map((c) => [c.key, c.label]),
            ),
          }
        : {}),
      docsNeeded: card.docs_needed,
      designNeeded: card.design_needed ?? false,
      investigationOnly: card.investigation_only ?? false,
      dependencies: deps.map((d) => ({
        ref: d.ref,
        title: d.title,
        status: d.status,
        landed: d.landed,
        kind: d.kind,
      })),
      attachments: await briefAttachments(ctx.pool, card.id),
      parent: parent ? { ref: parent.ref, title: parent.title } : undefined,
      ...(outsideMark ? { untrusted: outsideMark } : {}),
      ...(card.origin === 'form' ? { fromForm: true as const } : {}),
    },
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      workingBranch: project.working_branch,
      ...(project.branch_prefix ? { branchPrefix: project.branch_prefix as string } : {}),
      e2eGlobs: project.e2e_globs,
      architecturalGlobs: project.architectural_globs,
      vaultFolder: project.vault_folder ?? undefined,
      ...(businessCard ? { repoless: true as const } : {}),
      ...(repo?.project_path ? { projectPath: repo.project_path as string } : {}),
      postMergeUnits: project.post_merge_units !== false,
    },
    role: {
      key: role.definition.key,
      name: role.definition.name,
      instructions: role.definition.instructions,
      coreRules: role.definition.coreRules,
      extensions: mergedInstr || undefined,
      skills: await effectiveAgentSkills(ctx.pool, agent),
    },
    ...(['test', 'qa_steps'].includes(stage.id) && riskOf(card)
      ? { reviewRisk: riskOf(card) as NonNullable<ReturnType<typeof riskOf>> }
      : {}),
    ...(card.design_needed || card.investigation_only || card.investigation
      ? {
          investigation: investigationBrief(
            card,
            project,
            opts.vaultAvailable ?? (await projectHasVault(ctx.pool, project.id)),
            opts.readOnly
              ? await unlandedForDesign(
                  ctx.pool,
                  deps.filter((d) => !d.landed && d.actsAs === 'code'),
                )
              : undefined,
          ),
        }
      : {}),
    handoffs: handoffs.map((h) => ({
      stage: h.stage,
      agentName: h.agent_name ?? 'unknown',
      outcome: h.outcome,
      note: h.note,
      at: iso(h.created_at) as string,
    })),
    ...(stage.id === DESIGN_REVIEW_STAGE ? { designReview: await designReviewBlock(ctx.pool, card) } : {}),
    reviewComments: reviewCommentsOf(
      lastChanges,
      card,
      await personSendBack(ctx.pool, card),
      await lastTestRework(ctx.pool, card.id),
    ),
    thread: capThread(thread.reverse().map(briefThreadMessage), opts.fullThread),
    ...(ownerNotes && (ownerNotes.notes.length || ownerNotes.omitted)
      ? {
          ownerNotes: {
            notes: ownerNotes.notes.map(({ id: _id, ...n }) => n),
            omitted: ownerNotes.omitted,
          },
        }
      : {}),
    ...(shift.kind === 'card' ? { threadTotal: await threadTotalOf(ctx.pool, card.id) } : {}),
    standingOrders: [
      ...(await standingOrdersFor(ctx.pool, card.org_id, card.project_id)),
      ...(extension?.standingOrders ?? []).map((body, i) => ({
        title: `Owner standing order for ${role.definition.name} ${i + 1}`,
        body,
      })),
    ],
    ledger: cardLedger.entries,
    ...(cardLedger.total > cardLedger.entries.length ? { ledgerTotal: cardLedger.total } : {}),
    ...(await testerEnvironment(ctx, card, agent, shift)),
    ...(await consultationsOf(ctx, card.id)),
    ...(await testGapsOf(ctx, card, agent)),
    ...(project.test_without_environment && agent.role_key === 'builder' && !agent.is_devops
      ? { builderTestsNonBlocking: true }
      : {}),
    ...(await leanBrief(ctx, card, project, stage.id, agent)),
    ...checksBrief(
      card,
      project,
      stage,
      agent,
      await runnerHasChecksPolicy(ctx.pool, shift.workstation_id ?? agent.workstation_id),
    ),
    ...(await suiteJobBrief(ctx, card, agent)),
    ...(project.test_without_environment && agent.role_key === 'tester' && !agent.is_devops
      ? { testWithoutEnvironment: true }
      : {}),
    ...(card.card_type === 'feed'
      ? {
          feed: {
            candidates: stage.id === 'curate' ? ((await scoutCandidates(ctx.pool, card.id)) ?? []) : [],
            seenUrls: await seenUrls(ctx.pool, card.project_id),
            tasteSeed: await tasteSeedFor(ctx.pool, card.project_id, card.interest_id),
          },
        }
      : {}),
  };
}

/** The consultations about the card: pending advice is listed with its note, never a blocker. */
async function consultationsOf(
  ctx: Ctx,
  cardId: string,
): Promise<{ consultations?: ShiftBrief['consultations'] }> {
  const list = await cardConsultations(ctx.pool, cardId);
  return list.length ? { consultations: list } : {};
}

/**
 * The builder test runs of the card that were not run without an environment: the reviewer and the tester must know.
 * A gap with no DevOps request (no engineer on the workstation) is sent with `requestId: ''`: older runners drop a
 * `shift.start` whose brief fails their schema, so the field stays a string.
 */
async function testGapsOf(ctx: Ctx, card: Row, agent: Row): Promise<{ testGaps?: ShiftBrief['testGaps'] }> {
  if (agent.is_devops) return {};
  const gaps = await rows(
    ctx.pool,
    `SELECT g.*, a.name AS agent_name FROM card_test_gaps g LEFT JOIN agents a ON a.id = g.agent_id
      WHERE g.card_id=$1 ORDER BY g.created_at`,
    [card.id],
  );
  if (gaps.length === 0) return {};
  return {
    testGaps: gaps.map((g) => ({
      requestId: g.request_id ?? '',
      reason: g.reason,
      stage: g.stage,
      agentName: g.agent_name ?? 'the builder',
      at: iso(g.created_at) as string,
      detail: g.detail,
      ...(g.result_at
        ? {
            result: {
              status: g.result_status,
              summary: g.result_summary ?? '',
              at: iso(g.result_at) as string,
            },
          }
        : {}),
    })),
  };
}

/**
 * A suite card's tester gets the result of the runner's suite job (the suite has already run; the tester reads the
 * results). No job, or a job whose verdict is `no_suite`, keeps the old flow (nothing is added for `no_suite`).
 */
export async function suiteJobBrief(ctx: Ctx, card: Row, agent: Row): Promise<Partial<ShiftBrief>> {
  if (agent.role_key !== 'tester' || agent.is_devops || !isSuiteCard(card.card_type, card.origin)) return {};
  const job = await finalSuiteJobOf(ctx.pool, card.id as string);
  if (!job || job.verdict === 'no_suite') {
    // no job: the old flow, but the report still says what "What the regression runs" leaves out
    const project = await one(ctx.pool, 'SELECT * FROM projects WHERE id=$1', [card.project_id]);
    const lines = renderExcludedSection(
      RegressionScopeReportSchema.parse({
        scope: effectiveScope(card, project),
        excluded: excludedUnitSuites(
          integrationTestsOf(project),
          (card.repo_id ?? null) as string | null,
          effectiveScope(card, project),
          false,
        ),
      }),
    );
    return lines.length ? { suiteScopeExcluded: lines.slice(0, 200) } : {};
  }
  const summary = (job.summary ?? null) as SuiteJobSummary | null;
  const verdict = job.verdict === 'passed' || job.verdict === 'failed' ? job.verdict : 'incomplete';
  return {
    suiteJob: {
      jobId: job.id as string,
      status: job.status as string,
      verdict,
      commit: (job.commit ?? null) as string | null,
      counts: summary?.counts ?? { passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 0 },
      batches: (summary?.batches ?? []).slice(0, 400).map((b) => ({
        seq: b.seq,
        targets: b.targets,
        runsIn: b.runsIn,
        status: b.status,
        reason: b.reason,
        counts: b.counts,
      })),
      notRun: (summary?.notRun ?? []).slice(0, 200),
      resultsSha256: (job.results_sha256 ?? null) as string | null,
      ...(summary?.scopeReport ? { excluded: renderExcludedSection(summary.scopeReport).slice(0, 200) } : {}),
    },
  };
}

/**
 * The handoff checks of an agent stage with a worktree claimed by a builder, tester or writer (`HANDOFF_CHECK_ROLES`): the
 * project's confirmed checks of the card's repository (the runner runs them over the whole repository at the role's success
 * handoff) and whether the runner should propose checks or unit suites from the repository first (once per repository).
 * A builder also gets the confirmed unit suites (the tests of the changed files run at its handoff); a tester never does,
 * but gets them as `guardSuites`, used only to run the handoff guard tests (GWP-323), never a related run.
 * A suite card's tester gets `regressionUnits`: every confirmed unit suite of the repository, which the runner runs whole.
 * An older runner ignores all of it.
 */
export function checksBrief(
  card: Row,
  project: Row,
  stage: { id?: string; worktree?: string; requireBuildEvidence?: boolean },
  agent: Row,
  policy2: boolean,
): Partial<ShiftBrief> {
  if (!card.repo_id || agent.is_devops) return {};
  if (!stage.worktree || stage.worktree === 'none') return {};
  // the three roles that hand off changed files, and any role (a custom one) at a build stage that keeps build evidence
  if (!isHandoffCheckRole(agent.role_key) && !stage.requireBuildEvidence) return {};
  const s = integrationTestsOf(project);
  const repo = card.repo_id as string;
  const detect =
    !s.checkDetection.includes(repo) && !s.suites.some((x) => x.kind === 'check' && x.repoId === repo);
  const builder = agent.role_key === 'builder';
  const units = builder ? unitSuites(s, repo) : [];
  const guardSuites = agent.role_key === 'tester' ? unitSuites(s, repo) : [];
  const detectUnits =
    builder &&
    !s.unitDetection.includes(repo) &&
    !s.suites.some((x) => x.kind === 'unit' && x.repoId === repo);
  // An older runner (no `checks:2`) cannot run the unit suites of a suite card: it keeps today's behaviour for one release.
  const suiteCard = policy2 && agent.role_key === 'tester' && isSuiteCard(card.card_type, card.origin);
  let regression = suiteCard ? regressionUnitSuites(s, repo, effectiveScope(card, project)) : [];
  // GWP-118: the unit suites the builder's handoff did not finish (no failures) run in full in the Test stage, each with
  // its own timeout. The latest build evidence decides: a later round that finished its checks clears it.
  let handoffUnfinished: ShiftBrief['handoffUnfinished'];
  if (policy2 && agent.role_key === 'tester' && stage.id === 'test') {
    const left = unfinishedSuites(
      (card.build_evidence as { checks?: CheckEvidence[] } | null | undefined)?.checks,
    ).map((n) => n.toLowerCase());
    const mine = unitSuites(s, repo).filter((u) => left.includes(u.name.toLowerCase()));
    if (mine.length) {
      regression = [...regression, ...mine.filter((u) => !regression.some((r) => r.name === u.name))];
      const checks = ((card.build_evidence as { checks?: CheckEvidence[] }).checks ?? []).filter((c) =>
        mine.some((u) => u.name.toLowerCase() === c.name.toLowerCase()),
      );
      handoffUnfinished = {
        note: unfinishedAcceptedNote(checks).slice(0, 1000),
        suites: mine.map((u) => u.name.slice(0, 60)),
      };
    }
  }
  return {
    checks: {
      suites: checkSuites(s, repo),
      detect,
      handoffBudgetCapMin: s.handoffBudgetCapMin,
      ...(units.length ? { units } : {}),
      ...(detectUnits ? { detectUnits } : {}),
      ...(guardSuites.length ? { guardSuites } : {}),
    },
    ...(regression.length ? { regressionUnits: regression } : {}),
    ...(handoffUnfinished ? { handoffUnfinished } : {}),
  };
}

/**
 * The stored check results as the agent's runner can read them: a runner without `checks:2` does not know the statuses
 * `deferred` and `regression_only` and reads at most `CHECKS_MAX` results (its schema would refuse the whole shift), so it
 * gets those statuses as `preexisting` (shown as not blocking) with the summary saying what they were, and the first ten.
 */
async function checksForRunner(ctx: Ctx, agent: Row, checks: CheckEvidence[]): Promise<CheckEvidence[]> {
  if (
    checks.length <= CHECKS_MAX &&
    !checks.some((c) => c.status === 'deferred' || c.status === 'regression_only')
  )
    return checks;
  const caps = await one<{ capabilities: string[] }>(
    ctx.pool,
    'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
    [agent.workstation_id],
  );
  if (caps?.capabilities?.includes(CHECKS_POLICY_CAPABILITY)) return checks;
  // (an older runner also reads at most CHECKS_MAX results)
  return checks.slice(0, CHECKS_MAX).map((c) =>
    c.status === 'deferred' || c.status === 'regression_only'
      ? {
          ...c,
          status: 'preexisting' as const,
          summary: `${c.status === 'deferred' ? 'deferred' : 'not run at handoff'}: ${c.summary}`.slice(
            0,
            500,
          ),
        }
      : c,
  );
}

const REVIEW_SIDE = new Set(['pre_review', 'review', 'merge_review']);

/**
 * GWP-164: the checks that could not run before the runner applied a conflict resolution (stored on the card's merge
 * review), for the review and test stages, which run them again. Empty for any other stage.
 */
export function conflictChecksNotRunOf(
  mergeReview: unknown,
  stageId: string,
): Array<{ name: string; command: string; reason: string }> {
  if (!REVIEW_SIDE.has(stageId) && stageId !== 'test' && stageId !== 'qa_steps') return [];
  const list = (mergeReview as { checksNotRun?: unknown } | null | undefined)?.checksNotRun;
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (x): x is { name: string; command: string; reason: string } =>
        !!x &&
        typeof x === 'object' &&
        typeof (x as { name?: unknown }).name === 'string' &&
        typeof (x as { command?: unknown }).command === 'string' &&
        typeof (x as { reason?: unknown }).reason === 'string',
    )
    .slice(0, 20)
    .map((x) => ({ name: x.name, command: x.command, reason: x.reason }));
}

/** The stages whose brief lists the card's "E2E change required" entries (the tester's tasks; the others' context). */
const E2E_CHANGE_STAGES = new Set(['build', 'pre_review', 'review', 'merge_review', 'test', 'qa_steps']);

/**
 * lean team context, role-scoped by stage: the Card Brief (as written), the group, the build evidence and the high-risk paths
 * for the review side and the tester, a merge review's resolution, the card's changed paths for the tester's area E2E and
 * the open cards of the project for the planner. Absent for a card that has none of it (the older workflows).
 */
async function leanBrief(
  ctx: Ctx,
  card: Row,
  project: Row,
  stageId: string,
  agent: Row,
): Promise<Partial<ShiftBrief>> {
  const out: Partial<ShiftBrief> = {};
  if (card.card_brief) out.cardBrief = card.card_brief;
  if (E2E_CHANGE_STAGES.has(stageId)) {
    const e2eChanges = briefE2eChanges(e2eChangesOf(card));
    if (e2eChanges.length > 0) out.e2eChanges = e2eChanges;
  }
  if (card.group_id) {
    const others = await rows(
      ctx.pool,
      `SELECT ref, title, stage, status FROM cards WHERE project_id=$1 AND group_id=$2 AND id <> $3
        AND status NOT IN ('cancelled') ORDER BY number LIMIT 12`,
      [card.project_id, card.group_id, card.id],
    );
    out.group = {
      id: card.group_id,
      cards: others.map((c) => ({ ref: c.ref, title: c.title, stage: c.stage, status: c.status })),
    };
  }
  const ev = card.build_evidence as {
    sha: string;
    commands: Array<{ kind: string; command: string; status: string; result: string }>;
    waived?: string;
    at: string;
    checks?: CheckEvidence[];
  } | null;
  if (ev && (REVIEW_SIDE.has(stageId) || ['test', 'qa_steps'].includes(stageId))) {
    const checks = ev.checks?.length ? await checksForRunner(ctx, agent, ev.checks) : undefined;
    out.buildEvidence = {
      sha: ev.sha,
      commands: ev.commands,
      ...(ev.waived ? { waived: ev.waived } : {}),
      ...(checks?.length ? { checks } : {}),
      at: ev.at,
    };
  }
  if (card.high_risk && (REVIEW_SIDE.has(stageId) || stageId === 'test')) {
    const paths = (card.high_risk_paths ?? []) as string[];
    out.highRisk = { paths, labels: highRiskSummary(paths).labels };
  }
  if (card.merge_review && stageId === 'merge_review') {
    const m = card.merge_review as { oldHead?: string; newHead?: string; touched?: string[] };
    out.mergeReview = {
      ...(m.oldHead ? { oldHead: m.oldHead } : {}),
      ...(m.newHead ? { newHead: m.newHead } : {}),
      touched: m.touched ?? [],
    };
  }
  const notRun = conflictChecksNotRunOf(card.merge_review, stageId);
  if (notRun.length) out.conflictChecksNotRun = notRun;
  if (stageId === 'test' && agent.role_key === 'tester') {
    const d = await one(ctx.pool, 'SELECT paths FROM card_diffs WHERE card_id=$1', [card.id]);
    if (d?.paths) {
      const fields = (card.fields ?? {}) as Record<string, unknown>;
      out.e2e = {
        changedPaths: d.paths as string[],
        mapping: (project.e2e_areas as NonNullable<ShiftBrief['e2e']>['mapping']) ?? null,
        hint: [fields.affectedAreas, fields.testPlan].filter((x) => typeof x === 'string').join('\n'),
      };
    }
  }
  if (stageId === 'planning') {
    const open = await rows(
      ctx.pool,
      `SELECT ref, title, stage, group_id, fields->>'affectedAreas' AS areas FROM cards
        WHERE project_id=$1 AND id <> $2 AND status NOT IN ('done','cancelled','draft') ORDER BY number DESC LIMIT 40`,
      [card.project_id, card.id],
    );
    out.openCards = open.map((c) => ({
      ref: c.ref,
      title: c.title,
      stage: c.stage,
      ...(c.group_id ? { groupId: c.group_id } : {}),
      ...(c.areas ? { affectedAreas: String(c.areas).slice(0, 200) } : {}),
    }));
  }
  return out;
}

/** The environment a shift of an environment stage works against (backlog #59): the card's healthy test environment, or the target. */
async function testerEnvironment(
  ctx: Ctx,
  card: Row,
  agent: Row,
  shift: Row,
): Promise<{ environment: NonNullable<ShiftBrief['environment']> } | Record<string, never>> {
  if (agent.is_devops) return {};
  const env = await shiftEnvironmentFor(ctx.pool, card, shift.workstation_id ?? agent.workstation_id);
  return env ? { environment: env } : {};
}

/** Where the architect writes its report, and what was recorded once it did (docs/design/architect-and-workflows.md 3.4). */
function investigationBrief(
  card: Row,
  project: Row,
  vaultAvailable: boolean,
  unlanded?: NonNullable<NonNullable<ShiftBrief['investigation']>['unlandedDependencies']>,
): NonNullable<ShiftBrief['investigation']> {
  const target = resolveReportTarget({
    cardReportPath: card.fields?.reportPath,
    projectPath: project.investigation_path,
    projectLocation: project.investigation_location,
    ref: card.ref,
    title: card.title,
    vaultAvailable,
  });
  const rec = card.investigation as {
    reportPath: string;
    location: InvestigationLocation;
    summary: string;
    commit: string | null;
    body?: string;
    assumptions?: Array<{ assumption: string; dependency: string; ifWrong: string }>;
  } | null;
  const held = card.design_review?.state === 'waiting';
  const settings = reviewSettingsOf(project);
  return {
    sizing: {
      unit: settings.sizeUnit,
      budget: settings.sizeBudget,
      riskMapSet: settings.riskMap != null,
      sizeStatus: settings.status.size.active ? null : settings.status.size.reason,
      riskStatus: settings.status.risk.active ? null : settings.status.risk.reason,
    },
    reportPath: target.reportPath,
    location: target.location,
    ...(target.location === 'repo' && target.folder ? { folder: target.folder } : {}),
    investigationOnly: card.investigation_only ?? false,
    ...(target.vaultUnavailable ? { note: VAULT_UNAVAILABLE_NOTE } : {}),
    mergeMainFirst: card.merge_main_first ?? project.merge_main_first ?? true,
    ...(rec
      ? {
          report: {
            reportPath: rec.reportPath,
            location: rec.location,
            summary: rec.summary,
            ...(rec.commit ? { commit: rec.commit } : {}),
            ...(rec.body ? { body: rec.body } : {}),
          },
        }
      : {}),
    ...(unlanded ? { readOnly: true, unlandedDependencies: unlanded } : {}),
    ...(held
      ? {
          review: {
            assumptions: rec?.assumptions ?? [],
            dependencies: (card.design_review?.dependencies ?? []) as string[],
          },
        }
      : {}),
  };
}

/** The design review block: the round, the designers' names, earlier send-backs and the acceptance criteria. */
async function designReviewBlock(db: Queryable, card: Row): Promise<DesignReviewBrief> {
  const doc = card.design_approval as DesignApprovalDoc | null | undefined;
  const ids = doc?.designerAgentIds ?? [];
  const names = ids.length
    ? await rows(db, 'SELECT id, name FROM agents WHERE id = ANY($1::uuid[])', [ids])
    : [];
  const byId = new Map(names.map((r) => [String(r.id), String(r.name)]));
  const ac = ((card.fields ?? {}) as Record<string, unknown>).acceptanceCriteria;
  return designReviewBrief({
    doc,
    designerNames: ids.map((id) => byId.get(id) ?? 'an architect'),
    acceptanceCriteria: typeof ac === 'string' || Array.isArray(ac) ? (ac as string | string[]) : null,
  });
}

/** What a design made before its dependencies landed builds on: their specs, and their design reports if any. */
async function unlandedForDesign(
  db: Queryable,
  unlanded: Array<{ id: string; ref: string; title: string; status: string }>,
): Promise<NonNullable<NonNullable<ShiftBrief['investigation']>['unlandedDependencies']>> {
  const out: NonNullable<NonNullable<ShiftBrief['investigation']>['unlandedDependencies']> = [];
  for (const d of unlanded) {
    const c = await one(db, 'SELECT fields, investigation FROM cards WHERE id=$1', [d.id]);
    const f = (c?.fields ?? {}) as Record<string, unknown>;
    const spec = ['context', 'requirements', 'acceptanceCriteria']
      .flatMap((k) => (typeof f[k] === 'string' && f[k] ? [`${k}: ${f[k] as string}`] : []))
      .join('\n')
      .slice(0, 6000);
    const inv = c?.investigation as
      | { reportPath: string; location: 'repo' | 'vault'; summary: string; body?: string }
      | null
      | undefined;
    out.push({
      ref: d.ref,
      title: d.title,
      status: d.status,
      ...(spec ? { spec } : {}),
      ...(inv
        ? {
            report: {
              reportPath: inv.reportPath,
              location: inv.location,
              summary: inv.summary,
              ...(inv.body ? { body: inv.body.slice(0, 30000) } : {}),
            },
          }
        : {}),
    });
  }
  return out;
}

/** The vault a question or BA task shift of `projectId` reads (read-only), on the agent's workstation. */
export async function shiftVault(
  ctx: Ctx,
  agent: { workstation_id?: string | null },
  projectId: string,
): Promise<{ vaultId: string; kind: 'org' | 'project'; folder: string } | null> {
  const ws = agent.workstation_id
    ? await one(ctx.pool, 'SELECT user_id FROM workstations WHERE id=$1', [agent.workstation_id])
    : undefined;
  const v = ws ? await vaultForProject(ctx.pool, projectId, ws.user_id) : null;
  return v ? { vaultId: v.id, kind: v.kind, folder: v.folder } : null;
}

type ShiftVaultRef = { vaultId: string; kind: 'org' | 'project'; folder: string };

/**
 * The vaults a question or BA task shift of `projectId` reads (read-only) on the agent's workstation: the same set a card
 * shift of the project gets (`vaultsForCard`). `vault` stays the one vault writes go to (`vaultForProject`, exactly what
 * `shiftVault` returns), so a runner that reads only `vault` behaves as before; `vaults` is absent when there is none.
 */
export async function shiftVaults(
  ctx: Ctx,
  agent: { workstation_id?: string | null },
  projectId: string,
): Promise<{ vault: ShiftVaultRef | null; vaults?: ShiftVaultRef[] }> {
  const ws = agent.workstation_id
    ? await one(ctx.pool, 'SELECT user_id FROM workstations WHERE id=$1', [agent.workstation_id])
    : undefined;
  if (!ws) return { vault: null };
  const { primary, all } = await vaultsForCard(ctx.pool, projectId, ws.user_id);
  const out = (v: CardVault): ShiftVaultRef => ({ vaultId: v.id, kind: v.kind, folder: v.folder });
  return { vault: primary ? out(primary) : null, ...(all.length > 0 ? { vaults: all.map(out) } : {}) };
}

/** The `shift.start` payload for a fresh claim. */
/** The Claude account the shift was dispatched on (absent = main: docs/design/claude-accounts.md). */
export const accountOf = (shift: { account_key?: string | null }): { account?: { key: string } } =>
  shift.account_key ? { account: { key: shift.account_key } } : {};

/** Roles whose card shifts may reach the project's local test services (GWP-41). */
const TEST_SERVICE_ROLES: ReadonlySet<string> = new Set(['builder', 'reviewer', 'tester']);

/**
 * The project's declared local test services for this agent's shift, read at claim time (so a change applies from the
 * next shift). Empty unless the agent is a builder, reviewer or tester and not the DevOps engineer.
 */
export async function testServicesFor(
  ctx: Ctx,
  agent: { role_key?: string | null; is_devops?: boolean | null },
  projectId: string,
): Promise<LocalTestService[]> {
  if (agent.is_devops || !TEST_SERVICE_ROLES.has(agent.role_key ?? '')) return [];
  const row = await one(ctx.pool, 'SELECT test_services FROM projects WHERE id=$1', [projectId]);
  return LocalTestServicesSchema.safeParse(row?.test_services).data ?? [];
}

export async function buildShiftStart(ctx: Ctx, claim: ClaimResult): Promise<ShiftStartPayload | null> {
  const shift = await one(ctx.pool, 'SELECT * FROM shifts WHERE id=$1', [claim.shiftId]);
  const ownAgent = await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [claim.agentId]);
  if (!shift || !ownAgent) return null;
  const agent = await actingAgentRow(ctx.pool, shift, ownAgent);
  let brief = await buildBrief(ctx, shift, { readOnly: !!claim.worktree?.readOnly });
  if (!brief) return null;
  const worktree: WorktreeSpec | null = claim.worktree
    ? {
        mode: claim.worktree.readOnly ? 'readonly' : claim.worktree.created ? 'create' : 'reuse',
        repoId: claim.worktree.repoId,
        remoteUrlNormalized: claim.worktree.remoteUrlNormalized,
        baseBranch: claim.worktree.baseBranch,
        branchName: claim.worktree.branchName,
        path: claim.worktree.created ? undefined : claim.worktree.worktreePath,
        ...(claim.worktree.mainBranch ? { mainBranch: claim.worktree.mainBranch } : {}),
        ...(claim.worktree.stack ? { stack: worktreeStackOf(claim.worktree.stack) } : {}),
      }
    : null;
  // The one vault this card may read: its project vault (or the organization vault), only if this workstation's user can access it.
  const ws = await one(ctx.pool, 'SELECT user_id FROM workstations WHERE id=$1', [claim.workstationId]);
  const vaults = ws
    ? await vaultsForCard(ctx.pool, brief.project.id, ws.user_id)
    : { primary: null, all: [] };
  const vault = vaults.primary;
  // This workstation's user cannot reach a vault the project-level check found (an organization vault): the runner would refuse a vault report.
  if (!vault && brief.investigation?.location === 'vault')
    brief =
      (await buildBrief(ctx, shift, { vaultAvailable: false, readOnly: !!claim.worktree?.readOnly })) ??
      brief;
  // plugin MCP servers the project's Owner granted (names only; the runner holds the configuration)
  const mcp = await grantedMcpServers(ctx.pool, brief.project.id);
  const graph = await graphScopeFor(ctx, brief.project.id, brief.card.id);
  const resume = await affinityResume(ctx, claim, brief);
  const testServices = await testServicesFor(ctx, agent, brief.project.id);
  // lean team: the runner reports the paths changed since the commit the owner approved
  const approval = await one(
    ctx.pool,
    'SELECT owner_approval_required, owner_approved_sha, reviewed_sha, tested_sha FROM cards WHERE id=$1',
    [brief.card.id],
  );
  const approvalDiffFrom =
    approval?.owner_approval_required === true && /^[0-9a-f]{7,64}$/.test(approval.owner_approved_sha ?? '')
      ? (approval.owner_approved_sha as string)
      : undefined;
  // lean team: and since the commits the review and the test pass were given for
  const verdictDiffFrom = [
    ...new Set(
      [approval?.reviewed_sha, approval?.tested_sha].filter(
        (sha): sha is string => typeof sha === 'string' && /^[0-9a-f]{7,64}$/.test(sha),
      ),
    ),
  ];
  return {
    shiftId: claim.shiftId,
    claimId: claim.claimId,
    kind: 'card',
    agent: await agentSpecFor(ctx, agent, { explicit: await cardModelOverride(ctx, brief.card.id) }),
    brief,
    worktree,
    prepare: {
      rebase: claim.rebase,
      ...(claim.syncMain ? { syncMain: claim.syncMain } : {}),
      ...(claim.updateBranch ? { updateBranch: claim.updateBranch } : {}),
      ...(claim.updateBranchCommand ? { updateBranchCommand: claim.updateBranchCommand } : {}),
      ...(approvalDiffFrom ? { approvalDiffFrom } : {}),
      ...(verdictDiffFrom.length ? { verdictDiffFrom } : {}),
    },
    orgId: agent.org_id,
    maxShiftMinutes: claim.maxShiftMinutes,
    ...accountOf(shift),
    vault: vault ? { vaultId: vault.id, kind: vault.kind, folder: vault.folder } : null,
    ...(vaults.all.length > 0
      ? { vaults: vaults.all.map((v) => ({ vaultId: v.id, kind: v.kind, folder: v.folder })) }
      : {}),
    ...(graph ? { graph } : {}),
    // The card's own repository is its worktree; the project's reference repositories are opened besides, and every
    // repository of the organization for a role with `readOrgRepos` (the architect).
    readRepos: await shiftReadRepos(ctx, agent, brief.project.id, ws?.user_id, claim.worktree?.repoId),
    localReadRepos: await localReadRepos(ctx.pool, brief.project.id, claim.workstationId),
    ...(mcp.length > 0 ? { mcpServers: mcp } : {}),
    ...(testServices.length > 0 ? { testServices } : {}),
    ...resume,
  };
}

/**
 * The first message of a resumed session whose question was answered. An answer written through a public API key is
 * outside content: it is fenced and never called the owner's.
 */
export async function resumeQuestionOf(db: Queryable, deskItemId: string) {
  return one(
    db,
    `SELECT d.title, d.answer, d.status, d.keep_blocked_until,
            EXISTS (SELECT 1 FROM users u WHERE u.id = d.answered_by AND u.kind='operator') AS by_key
       FROM desk_items d WHERE d.id=$1`,
    [deskItemId],
  );
}

export function resumeAnswerMessage(
  question: string,
  answer: string,
  byKey: boolean,
  cardRef: string,
): string {
  if (!byKey)
    return `Your question was answered while you were away.\n\nQuestion: ${question}\n\nAnswer: ${answer}\n\nContinue with ${cardRef} from where you stopped.`;
  return `Your question was answered through a public API key while you were away, not by the owner.\n\nQuestion: ${question}\n\n${renderUntrusted('Answer written through an API key', answer)}\n\nContinue with ${cardRef} from where you stopped.`;
}

/**
 * A claim of a card the agent holds affinity to (it asked a question that stayed unanswered, or the review findings
 * went back to it): resume the agent's own session on this card and open it with the answer or the findings. Only when a
 * session id is known; otherwise the shift starts from the brief as usual.
 */
async function cardAffinityResume(
  ctx: Ctx,
  claim: ClaimResult,
  brief: ShiftBrief,
): Promise<{ resumeSessionId?: string; resumeMessage?: string }> {
  const card = await one(
    ctx.pool,
    `SELECT affinity_agent_id, affinity_session_id, affinity_until, affinity_reason, affinity_desk_item_id
       FROM cards WHERE id=$1`,
    [claim.cardId],
  );
  const now = ctx.clock.now();
  if (
    !card?.affinity_agent_id ||
    card.affinity_agent_id !== claim.agentId ||
    !card.affinity_until ||
    new Date(card.affinity_until) <= now
  )
    return {};
  const sessionId =
    (card.affinity_session_id as string | null) ??
    (
      await one<{ runtime_session_id: string }>(
        ctx.pool,
        `SELECT runtime_session_id FROM shifts WHERE card_id=$1 AND agent_id=$2 AND id <> $3
            AND runtime_session_id IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
        [claim.cardId, claim.agentId, claim.shiftId],
      )
    )?.runtime_session_id;
  if (!sessionId) return {};
  // The first message is sent once: a later claim of the same card resumes the session without repeating it.
  const setAt = new Date(new Date(card.affinity_until).getTime() - AFFINITY_HOURS * 3600_000);
  const since = await one(
    ctx.pool,
    `SELECT 1 FROM shifts WHERE card_id=$1 AND agent_id=$2 AND id <> $3 AND started_at > $4 LIMIT 1`,
    [claim.cardId, claim.agentId, claim.shiftId, setAt],
  );
  if (since) return { resumeSessionId: sessionId };
  let message = '';
  if (card.affinity_reason === 'question' && card.affinity_desk_item_id) {
    const q = await resumeQuestionOf(ctx.pool, card.affinity_desk_item_id);
    if (q?.status === 'answered' || q?.answer)
      message = resumeAnswerMessage(q.title, q.answer ?? '', q.by_key === true, brief.card.ref);
  } else if (card.affinity_reason === 'review' && brief.reviewComments.length > 0) {
    const c = brief.reviewComments[brief.reviewComments.length - 1];
    if (c)
      message = `${c.reviewerName} reviewed your work and asks for changes.\n\n${c.comments}${c.reasons.length ? `\n\nReasons: ${c.reasons.join(', ')}` : ''}${c.criteriaMissed.length ? `\n\nCriteria missed: ${c.criteriaMissed.join('; ')}` : ''}\n\nAddress them, then hand off again.`;
  }
  return { resumeSessionId: sessionId, ...(message ? { resumeMessage: message.slice(0, 38_000) } : {}) };
}

/**
 * A claim of a card the agent holds affinity to resumes its session on the card; otherwise a group builder moving to the next
 * card of its group (lean team) resumes the session of its last build shift in the group, with the next card as the first
 * message. The runner decides whether it may (120K tokens, 4 hours) and copies the transcript into the new worktree's folder.
 */
async function affinityResume(
  ctx: Ctx,
  claim: ClaimResult,
  brief: ShiftBrief,
): Promise<{ resumeSessionId?: string; resumeMessage?: string }> {
  const own = await cardAffinityResume(ctx, claim, brief);
  if (own.resumeSessionId || claim.stage !== 'build') return own;
  const card = await one(ctx.pool, 'SELECT group_id, project_id FROM cards WHERE id=$1', [claim.cardId]);
  if (!card?.group_id) return own;
  const last = await one<{ runtime_session_id: string; ref: string; title: string; card_id: string }>(
    ctx.pool,
    `SELECT s.runtime_session_id, c.ref, c.title, s.card_id FROM shifts s JOIN cards c ON c.id = s.card_id
      WHERE s.agent_id=$1 AND s.kind='card' AND s.stage='build' AND s.id <> $2 AND s.runtime_session_id IS NOT NULL
        AND c.project_id=$3 AND c.group_id=$4
      ORDER BY s.started_at DESC LIMIT 1`,
    [claim.agentId, claim.shiftId, card.project_id, card.group_id],
  );
  if (!last) return own;
  const message =
    last.card_id === claim.cardId
      ? ''
      : `Next card of your group ${card.group_id}: ${brief.card.ref} ${brief.card.title}. You built ${last.ref} before in this session. This card has its own worktree and branch: work only in the one you were given, and do not carry ${last.ref}'s changes over. Read its Card Brief and requirements, then build and hand off as usual.`;
  return { resumeSessionId: last.runtime_session_id, ...(message ? { resumeMessage: message } : {}) };
}

/** Reference repositories, plus (for a role with `readOrgRepos`) the organization's, without the card's own repository. */
async function shiftReadRepos(
  ctx: Ctx,
  agent: Row,
  projectId: string,
  workstationUserId: string | undefined,
  ownRepoId: string | undefined,
): Promise<ReadRepo[]> {
  const out = await referenceReadRepos(ctx.pool, projectId);
  if (agent.permissions?.readOrgRepos === true && workstationUserId) {
    const seen = new Set(out.map((r) => r.repoId));
    for (const r of await orgReadRepos(ctx.pool, agent.org_id, workstationUserId))
      if (!seen.has(r.repoId)) out.push(r);
  }
  return out.filter((r) => r.repoId !== ownRepoId);
}

const DEVOPS_MAX_SHIFT_MINUTES = 30;

/**
 * What `restart-check` may run for a card (GWP-598): the repository's confirmed checks, its unit suites and the built-in
 * assistant pack check, from the same functions as the handoff checks. Never E2E or integration suites.
 */
export function repairChecksOf(project: Record<string, unknown>, repoId: string): RepairCheck[] {
  const s = integrationTestsOf(project);
  return [
    ...checkSuites(s, repoId).map((suite) => ({ name: suite.name, kind: 'check' as const, suite })),
    ...unitSuites(s, repoId).map((suite) => ({ name: suite.name, kind: 'unit' as const, suite })),
    { name: ASSISTANT_PACK_CHECK_NAME, kind: 'pack' as const },
  ].slice(0, 50);
}

/** The card a DevOps request was filed for: fields, project, repository and the latest comments (oldest first). */
export async function devopsCardBrief(
  ctx: Ctx,
  cardId: string,
  orgId: string,
): Promise<DevopsShift['card'] | undefined> {
  const card = await one(ctx.pool, 'SELECT * FROM cards WHERE id=$1 AND org_id=$2', [cardId, orgId]);
  if (!card) return undefined;
  // integration_tests: the restartable checks (repairChecksOf); nothing else of the project row reaches the brief
  const project = await one(
    ctx.pool,
    'SELECT key, name, working_branch, integration_tests FROM projects WHERE id=$1',
    [card.project_id],
  );
  const repo = card.repo_id
    ? await one(
        ctx.pool,
        'SELECT name, remote_url_normalized, working_branch, project_path FROM project_repos WHERE id=$1',
        [card.repo_id],
      )
    : undefined;
  const workingBranch = (repo?.working_branch ?? project?.working_branch) as string | null | undefined;
  const comments = await rows(
    ctx.pool,
    `SELECT m.kind, m.body, m.data, m.created_at, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id=$1 ORDER BY m.created_at DESC, m.event_seq DESC LIMIT 10`,
    [card.id],
  );
  // Text from outside (e-mail, webhook, API key) reaches the agent inside an untrusted block here too.
  const outside = await cardOutsideOf(ctx.pool, card.id, orgId);
  const outsideFields = outside?.fields ?? [];
  const outsideTitle = Boolean(outside?.title);
  const what = outside?.label ?? (outside ? (outside.kind === 'webhook' ? 'Webhook' : 'E-mail') : 'Webhook');
  const fields = { ...((card.fields ?? {}) as Record<string, unknown>) };
  for (const key of outsideFields as string[]) {
    const v = fields[key];
    if (v !== undefined && v !== null)
      fields[key] = renderUntrusted(`${what}: ${key}`, typeof v === 'string' ? v : JSON.stringify(v));
  }
  return {
    ref: card.ref,
    ...briefWorkRef(card),
    title: outsideTitle ? renderUntrusted(`${what} subject`, card.title) : card.title,
    cardType: card.card_type,
    stage: card.stage ?? undefined,
    status: card.status,
    fields,
    project: project ? { key: project.key, name: project.name } : undefined,
    repo: repo?.name,
    ...(card.branch_name ? { branch: String(card.branch_name).slice(0, 300) } : {}),
    ...(card.worktree_path ? { worktreePath: String(card.worktree_path).slice(0, 4000) } : {}),
    ...(repo?.remote_url_normalized ? { remoteUrlNormalized: repo.remote_url_normalized as string } : {}),
    ...(workingBranch ? { workingBranch: String(workingBranch).slice(0, 200) } : {}),
    ...(repo?.project_path ? { projectPath: String(repo.project_path).slice(0, 400) } : {}),
    ...(card.repo_id && project ? { repairChecks: repairChecksOf(project, card.repo_id) } : {}),
    attachments: await briefAttachments(ctx.pool, card.id),
    comments: comments.reverse().map((m) => ({
      authorName: m.user_name ?? m.agent_name ?? 'system',
      kind: m.kind,
      body: outsideLabelOf(m.data) ? renderUntrusted(outsideLabelOf(m.data) as string, m.body) : m.body,
      at: iso(m.created_at) as string,
    })),
    commentsTotal: await threadTotalOf(ctx.pool, card.id),
  };
}

/**
 * "Ask DevOps": the instruction followed by what the user was looking at (page, project, card, repository, workstation,
 * the last error), resolved to names. Plain text, so the runner's brief needs no new field.
 */
export async function withRequestContext(ctx: Ctx, req: Record<string, any>): Promise<string> {
  const c = (req.context ?? null) as Record<string, string | undefined> | null;
  if (!c) return req.summary;
  // Defence in depth: only entities of the request's own organization are ever resolved.
  const orgId = req.org_id as string;
  const lines: string[] = [];
  if (req.origin) lines.push(`Asked from: ${req.origin}`);
  if (c.route) lines.push(`Page: ${c.route}`);
  if (c.projectId) {
    const p = await one(ctx.pool, 'SELECT key, name FROM projects WHERE id=$1 AND org_id=$2', [
      c.projectId,
      orgId,
    ]);
    if (p) lines.push(`Project: ${p.name} (${p.key})`);
  }
  if (c.cardId) {
    const k = await one(ctx.pool, 'SELECT ref, title FROM cards WHERE id=$1 AND org_id=$2', [
      c.cardId,
      orgId,
    ]);
    if (k) lines.push(`Card: ${k.ref} ${k.title}`);
  }
  if (c.repoId) {
    const r = await one(
      ctx.pool,
      'SELECT r.name FROM project_repos r JOIN projects p ON p.id = r.project_id WHERE r.id=$1 AND p.org_id=$2',
      [c.repoId, orgId],
    );
    if (r) lines.push(`Repository: ${r.name}`);
  }
  if (c.deskItemId) {
    const d = await one(ctx.pool, 'SELECT title FROM desk_items WHERE id=$1 AND org_id=$2', [
      c.deskItemId,
      orgId,
    ]);
    if (d) lines.push(`Desk item: ${d.title}`);
  }
  // a bootstrap request: an older runner drops the typed `bootstrap` field, so the job and step travel here too
  if (c.requestKind === 'bootstrap' && c.jobId && c.step) {
    const s = await one(
      ctx.pool,
      `SELECT s.error_code FROM bootstrap_steps s JOIN bootstrap_jobs j ON j.id = s.job_id
        WHERE s.job_id=$1 AND s.step=$2 AND j.org_id=$3`,
      [c.jobId, c.step, orgId],
    );
    lines.push(
      `Start the project: job ${c.jobId}, step ${c.step}${s?.error_code ? ` (error ${s.error_code})` : ''}`,
    );
    lines.push(
      'Look at and repair this computer only; start nothing else (no runs, deploys, scans or cards).',
    );
  }
  if (c.errorText) lines.push(`Last error:\n${c.errorText}`);
  // 1.10.0 (R18-T): the names, titles and error text come from other people and agents, not from the person who asked.
  // They are fenced even in the workstation owner's own request, which the DevOps prompt shows as the instruction.
  return lines.length
    ? `${req.summary}\n\nContext the user was looking at:\n${renderOrgText('Context the user was looking at', lines.join('\n'))}`
    : req.summary;
}

/** The projects a DevOps request touches: its card's, the one the user was looking at, a run's and a hygiene run's. */
async function devopsProjectIds(ctx: Ctx, req: Row, orgId: string): Promise<string[]> {
  const ids = new Set<string>();
  const add = (v: unknown) => typeof v === 'string' && ids.add(v);
  if (req.card_id)
    add((await one(ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [req.card_id]))?.project_id);
  const c = (req.context ?? null) as { projectId?: string; envId?: string } | null;
  if (c?.projectId)
    add((await one(ctx.pool, 'SELECT id FROM projects WHERE id=$1 AND org_id=$2', [c.projectId, orgId]))?.id);
  if (c?.envId)
    add((await one(ctx.pool, 'SELECT project_id FROM run_environments WHERE id=$1', [c.envId]))?.project_id);
  for (const r of (req.hygiene?.repos ?? []) as Array<{ projectId?: string }>) add(r.projectId);
  return [...ids];
}

type Order = { title: string; body: string };

/**
 * Standing orders for a DevOps shift (backlog #75): the organization-wide ones, those of every project the request
 * touches, and the owner's standing orders for the DevOps role. Before this the brief carried none, so the engineer never saw them.
 *
 * 1.10.0 (R18-T): a DevOps shift runs outside the sandbox, so only orders the workstation owner wrote bind it
 * (`binding`). Everything else (orders by other people or agents, and the role's extension orders, which record no
 * author) is `context`: the prompt shows it fenced. The runner may also pin orders locally (`guildwise-runner orders pin`).
 */
export async function devopsStandingOrders(
  ctx: Ctx,
  req: Row,
  orgId: string,
  roleKey: string,
  workstationUserId: string,
): Promise<{ binding: Order[]; context: Order[] }> {
  const ext = await one(ctx.pool, 'SELECT extensions FROM role_extensions WHERE org_id=$1 AND role_key=$2', [
    orgId,
    roleKey,
  ]);
  const roleOrders = (
    (ext?.extensions as { standingOrders?: string[] } | undefined)?.standingOrders ?? []
  ).map((body, i) => ({ title: `Owner standing order for DevOps ${i + 1}`, body }));
  // The same orders `standingOrdersForProjects` returns, with their authors.
  const projectIds = [...new Set(await devopsProjectIds(ctx, req, orgId))];
  const entries = await rows(
    ctx.pool,
    `SELECT e.title, e.body, e.created_by_kind, e.created_by_id, p.key AS project_key
       FROM ledger_entries e LEFT JOIN projects p ON p.id = e.project_id
      WHERE e.org_id=$1 AND e.scope='standing_order' AND e.superseded_by IS NULL AND e.retired_at IS NULL
        AND (e.project_id IS NULL OR e.project_id = ANY($2::uuid[]))
      ORDER BY e.project_id NULLS FIRST, e.created_at, e.id`,
    [orgId, projectIds],
  );
  const binding: Order[] = [];
  const context: Order[] = [];
  for (const e of entries) {
    const order = { title: e.project_key ? `${e.project_key}: ${e.title}` : e.title, body: e.body };
    if (e.created_by_kind === 'user' && e.created_by_id === workstationUserId) binding.push(order);
    else context.push(order);
  }
  return { binding, context: [...context, ...roleOrders] };
}

/**
 * The `shift.start` for one DevOps request. A DevOps shift has no card, but the runner's shift machinery is brief
 * driven, so the brief carries a placeholder card ("DEVOPS") and the real request travels in `devops`.
 */
async function mergeWaiver(ctx: Ctx, cardId: string | null): Promise<{ mergeApprovalWaived?: true }> {
  if (!cardId) return {};
  const p = await one(
    ctx.pool,
    'SELECT p.* FROM cards c JOIN projects p ON p.id = c.project_id WHERE c.id = $1',
    [cardId],
  );
  return projectWaivesMergeApproval(p) ? { mergeApprovalWaived: true } : {};
}

/** GWP-597: the repair action the requester named (stored valid; anything that no longer parses is dropped). */
function repairOf(req: Row): { repair?: RepairRequest } {
  if (!req.repair || !req.card_id) return {};
  const r = RepairRequestSchema.safeParse(req.repair);
  return r.success ? { repair: r.data } : {};
}

/**
 * GWP-596: a request for the platform project (its card's project, or the project it names) carries the platform guard,
 * whoever asked, so the DevOps prompt lists it.
 */
async function platformGuardOf(ctx: Ctx, req: Row): Promise<{ platformGuard?: true }> {
  const card = req.card_id
    ? await one(ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [req.card_id])
    : undefined;
  const projectId =
    (card?.project_id as string | undefined) ?? ((req.context ?? {}) as { projectId?: string }).projectId;
  return projectId && (await isPlatformProject(ctx.pool, projectId)) ? { platformGuard: true } : {};
}

/**
 * The card a conflict request (G-Q2) was filed for, with its branch: the only card branch the runner lets a DevOps shift
 * move (uat-runner-fixes-3 finding 2). Only for `origin = 'conflict'`, which only the server sets.
 */
async function conflictCardOf(
  ctx: Ctx,
  req: Row,
): Promise<{
  conflictCard?: { ref: string; branch: string };
  conflictRepo?: { repoId: string; localPath: string; workingBranch: string };
}> {
  if (req.origin !== 'conflict') return {};
  if (!req.card_id) {
    // T7: a working-branch conflict hygiene found; the runner moves that branch itself after "Resolved:"
    const c = (req.context ?? {}) as { repoId?: unknown; localPath?: unknown; workingBranch?: unknown };
    return typeof c.repoId === 'string' &&
      typeof c.localPath === 'string' &&
      typeof c.workingBranch === 'string'
      ? { conflictRepo: { repoId: c.repoId, localPath: c.localPath, workingBranch: c.workingBranch } }
      : {};
  }
  const c = await one(ctx.pool, 'SELECT ref, branch_name FROM cards WHERE id = $1', [req.card_id]);
  return c?.ref && c.branch_name
    ? { conflictCard: { ref: String(c.ref), branch: String(c.branch_name) } }
    : {};
}

/**
 * quiet-approvals S7: a conflict request carries the confirmed checks of the conflicted repository, so the runner runs them
 * (in a box) on the resolution before it moves the real branch, and refuses the move when one fails.
 */
async function conflictChecksOf(ctx: Ctx, req: Row): Promise<Partial<ShiftBrief>> {
  if (req.origin !== 'conflict') return {};
  let repoId: string | undefined;
  if (req.card_id) {
    const c = await one(ctx.pool, 'SELECT repo_id FROM cards WHERE id = $1', [req.card_id]);
    repoId = c?.repo_id ? String(c.repo_id) : undefined;
  } else {
    const c = (req.context ?? {}) as { repoId?: unknown };
    repoId = typeof c.repoId === 'string' ? c.repoId : undefined;
  }
  if (!repoId) return {};
  const project = await one(
    ctx.pool,
    'SELECT p.* FROM projects p JOIN project_repos r ON r.project_id = p.id WHERE r.id = $1',
    [repoId],
  );
  if (!project) return {};
  return { checks: { suites: checkSuites(integrationTestsOf(project), repoId), detect: false } };
}

/** The environment question behind a request (its `problem_key`, else the desk item it names), with the owner's answer. */
export async function environmentProblemBrief(
  db: Queryable,
  req: Row,
): Promise<{ environmentProblem?: NonNullable<DevopsShift['environmentProblem']> }> {
  const deskItemId = (req.context as { deskItemId?: string } | null)?.deskItemId;
  const item = await one(
    db,
    `SELECT title, status, answer, answered_at,
            EXISTS (SELECT 1 FROM users u WHERE u.id = desk_items.answered_by AND u.kind='operator') AS by_key
       FROM desk_items
      WHERE org_id=$1 AND subkind=$2 AND (($3::text IS NOT NULL AND subject_key=$3) OR ($4::uuid IS NOT NULL AND id=$4))
      ORDER BY (status='open') DESC, created_at DESC LIMIT 1`,
    [req.org_id, DESK_SUBKIND.environmentProblem, req.problem_key ?? null, deskItemId ?? null],
  );
  if (!item || !['open', 'answered'].includes(item.status)) return {};
  return {
    environmentProblem: {
      question: String(item.title).slice(0, 4000),
      status: item.status,
      ...(item.status === 'answered'
        ? {
            answer: String(item.answer ?? '').slice(0, 4000),
            answeredAt: iso(item.answered_at) as string,
            ...(item.by_key === true ? { answeredByKey: true } : {}),
          }
        : {}),
    },
  };
}

/**
 * The project repositories with a clone on a workstation, with their registered remote (credentials scrubbed). The
 * runner uses it to broker fetch and push to a loopback or private git host. The server has no view of the
 * workstation's network, so it sends all of them and the runner filters.
 */
export async function registeredReposOf(
  db: Queryable,
  workstationId: string,
): Promise<NonNullable<DevopsShift['registeredRepos']>> {
  const found = await rows<{
    id: string;
    name: string;
    remote_url: string;
    remote_url_normalized: string;
    key: string;
  }>(
    db,
    `SELECT DISTINCT pr.id, pr.name, pr.remote_url, pr.remote_url_normalized, p.key
       FROM workstation_repos wr
       JOIN project_repos pr ON pr.id = wr.project_repo_id AND pr.removed_at IS NULL
       JOIN projects p ON p.id = pr.project_id
      WHERE wr.workstation_id = $1
      ORDER BY p.key, pr.name
      LIMIT 200`,
    [workstationId],
  );
  return found.map((r) => ({
    repoId: r.id,
    projectKey: r.key,
    name: r.name,
    remoteUrl: scrubRemoteUrl(r.remote_url),
    remoteUrlNormalized: r.remote_url_normalized,
  }));
}

export async function buildDevopsShiftStart(
  ctx: Ctx,
  requestId: string,
  shiftId: string,
): Promise<ShiftStartPayload | null> {
  const req = await one(ctx.pool, 'SELECT * FROM devops_requests WHERE id=$1', [requestId]);
  if (!req) return null;
  const agent = await one(ctx.pool, 'SELECT * FROM agents WHERE id=$1', [req.devops_agent_id]);
  const ws = await one(ctx.pool, 'SELECT id, name, user_id, devops_access FROM workstations WHERE id=$1', [
    req.workstation_id,
  ]);
  if (!agent || !ws) return null;
  const role = await loadRole(ctx.pool, agent.org_id, agent.role_key, agent.role_version);
  if (!role) return null;
  const card = req.card_id ? await devopsCardBrief(ctx, req.card_id, req.org_id) : undefined;
  // A scan is read-only. If its brief cannot be built the request fails here instead of running as an ordinary DevOps shift.
  const reqKind = ((req.context ?? {}) as { requestKind?: string }).requestKind;
  const scanKind = reqKind === 'run_scan' || reqKind === 'deploy_scan' ? reqKind : undefined;
  const scan = scanKind ? ((await scanBriefFor(ctx, req)) ?? undefined) : undefined;
  // "Ask ... to look" on a failed Start-the-project step: look at and repair this computer only, start nothing else
  const bootstrap = reqKind === 'bootstrap' ? await bootstrapBriefFor(ctx.pool, req) : undefined;
  // A request picked up again (re-queued, resumed, retried): facts only, the runner writes the re-check instructions.
  let recheck: { askedAt: string; earlierShifts: number } | undefined;
  if (!scanKind && !req.hygiene && req.origin !== 'conflict') {
    const dispatched = await one(
      ctx.pool,
      `SELECT count(*)::int AS n FROM events WHERE stream_id=$1 AND type='DevOpsShiftDispatched'`,
      [streamId.thread(requestId)],
    );
    const earlier = Math.max(0, Number(dispatched?.n ?? 0) - 1);
    const asked = new Date(req.created_at);
    if (
      (earlier >= 1 && ctx.clock.now().getTime() - asked.getTime() >= DEVOPS_RECHECK_AFTER_MS) ||
      (req.attempt ?? 1) > 1
    )
      recheck = { askedAt: asked.toISOString(), earlierShifts: earlier };
  }
  if (scanKind && !scan) {
    await ctx.store.append([
      {
        streamId: streamId.thread(requestId),
        event: {
          type: 'DevOpsRequestCompleted',
          payload: {
            requestId,
            status: 'failed',
            summary: 'The scan could not be prepared (the project or its repositories are gone).',
          },
        },
        actor: SYSTEM_ACTOR,
        scope: { orgId: req.org_id, projectId: null, audience: 'org' },
      },
    ]);
    return null;
  }
  const history = await rows(
    ctx.pool,
    `SELECT m.kind, m.body, m.created_at, u.display_name AS user_name, a.name AS agent_name FROM thread_messages m
       LEFT JOIN users u ON u.id = m.author_user_id LEFT JOIN agents a ON a.id = m.author_agent_id
      WHERE m.thread_id=$1 ORDER BY m.created_at, m.event_seq LIMIT 30`,
    [req.thread_id],
  );
  const ap = req.approval as {
    action: string;
    reason: string;
    commands: string[];
    resolution: string | null;
    note?: string;
  } | null;
  const placeholder = { id: requestId, key: 'DEVOPS', name: 'DevOps', ref: 'DEVOPS' };
  const orders = await devopsStandingOrders(ctx, req, agent.org_id, role.definition.key, ws.user_id);
  // Only the workstation owner's own words are an instruction to a shift outside the sandbox (R18-T, R18-D).
  const fromWorkstationOwner = req.requested_by_kind === 'user' && req.requested_by_id === ws.user_id;
  const brief: ShiftBrief = {
    shift: {
      id: shiftId,
      kind: 'devops',
      stage: 'devops',
      stageLabel: 'DevOps request',
      doneCriteria: 'The request is done within the granted access, or the manager approved what it needs.',
      outcomes: devopsBriefOutcomes(),
      maxShiftMinutes: DEVOPS_MAX_SHIFT_MINUTES,
    },
    agent: briefAgent(agent),
    card: {
      id: requestId,
      ref: placeholder.ref,
      title: String(req.summary).replace(/\s+/g, ' ').slice(0, 120),
      cardType: 'support',
      fields: {},
      riskTier: null,
      reworkRound: 0,
      completionAction: null,
      docsNeeded: false,
      dependencies: [],
    },
    project: {
      id: placeholder.id,
      key: placeholder.key,
      name: placeholder.name,
      workingBranch: 'main',
      e2eGlobs: [],
      architecturalGlobs: [],
    },
    role: {
      key: role.definition.key,
      name: role.definition.name,
      instructions: role.definition.instructions,
      coreRules: role.definition.coreRules,
      skills: agent.skills,
    },
    handoffs: [],
    reviewComments: [],
    thread: [],
    // Binding: only the workstation owner's orders; the organization's and its projects' others travel as context.
    standingOrders: orders.binding,
    ledger: [],
    ...(await conflictChecksOf(ctx, req)),
  };
  return {
    shiftId,
    claimId: randomUUID(),
    kind: 'devops',
    agent: await agentSpecFor(ctx, agent),
    brief,
    worktree: null,
    prepare: { rebase: false },
    // the runner checks its local DevOps grant per organization (R18-S): without this it refused every DevOps shift
    orgId: agent.org_id,
    maxShiftMinutes: DEVOPS_MAX_SHIFT_MINUTES,
    devops: {
      requestId,
      threadId: req.thread_id,
      summary: await withRequestContext(ctx, req),
      requestedBy: {
        kind: req.requested_by_kind,
        id: req.requested_by_id,
        name: req.requested_by_name ?? undefined,
      },
      ...(req.origin ? { origin: req.origin } : {}),
      card,
      workstationName: ws.name,
      ...(fromWorkstationOwner ? { fromWorkstationOwner: true } : {}),
      ...(orders.context.length ? { contextOrders: orders.context } : {}),
      access: DevOpsAccessSchema.parse(ws.devops_access ?? {}),
      ...(await mergeWaiver(ctx, req.card_id)),
      ...(await platformGuardOf(ctx, req)),
      ...repairOf(req),
      ...(await conflictCardOf(ctx, req)),
      ...(recheck ? { recheck } : {}),
      hygiene: req.hygiene ?? undefined,
      run: (await runBriefFor(ctx, req)) ?? undefined,
      ...(scan ? { scan } : {}),
      ...(scanKind ? { scanKind } : {}),
      ...(bootstrap ? { bootstrap } : {}),
      approval:
        ap?.resolution === 'approved'
          ? { action: ap.action, reason: ap.reason, commands: ap.commands ?? [], note: ap.note ?? undefined }
          : undefined,
      history: history.map((m) => ({
        authorName: m.user_name ?? m.agent_name ?? 'system',
        kind: m.kind,
        body: m.body,
        at: iso(m.created_at) as string,
      })),
      // p3 card 4: the job a CEO request runs (the runner keys its remembered yes on it, not on the CEO's wording)
      ...(req.origin === 'ceo' && typeof req.job_ref === 'string' ? { jobRef: req.job_ref } : {}),
      // A retry is the same request again: the runner tells a retry from a late start of a cancelled attempt by this
      ...((req.attempt ?? 1) > 1 ? { attempt: req.attempt } : {}),
      registeredRepos: await registeredReposOf(ctx.pool, req.workstation_id),
      ...(await environmentProblemBrief(ctx.pool, req)),
    },
    vault: null,
  };
}
