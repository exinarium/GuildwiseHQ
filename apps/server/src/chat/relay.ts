import { randomUUID } from 'node:crypto';
import {
  BA_ROLE_KEY,
  type CeoTurnProfile,
  CHAT_ACCOUNTS_CAPABILITY,
  CHAT_ACTIVITY_CAPABILITY,
  CHAT_ERROR,
  type ChatContext,
  type ChatSegment,
  canDirectAgentInOrg,
  capChatSegments,
  chatSegmentsText,
  DevOpsAccessSchema,
  DIRECT_RUNTIME,
  MENTION_LIMITS,
  type ModelChoice,
  mentionToolsFor,
  NOT_ANSWERED_TEXT,
  type ReadRepo,
  type RunnerToServerOf,
  type ServerToBrowser,
  streamId,
  summarizeCommandTexts,
  type ThreadMessageDto,
  type ToolCounts,
} from '@aom/shared';
import { orgOwnerId, orgRoleOf } from '../auth/org-context.ts';
import { projectRole } from '../authz/scope.ts';
import { DESK_TURN_FAILED_BODY, deskTurnData } from '../ceo/desk-chat.ts';
import { closePendingForTurn } from '../ceo/permissions.ts';
import { ceoHome, loadCeo } from '../ceo/state.ts';
import { ownsDevopsMachine, sharesAllowedProject } from '../commands/chats.ts';
import {
  agentActor,
  orgScope,
  projectScope,
  runnerActor,
  SYSTEM_ACTOR,
  userActor,
} from '../commands/common.ts';
import { graphScopeFor } from '../commands/graph.ts';
import { intakeContext } from '../commands/intake.ts';
import { grantedMcpServers, orgGrantedMcpServers } from '../commands/mcp-servers.ts';
import { boardPriorityScale } from '../commands/priority-scale.ts';
import { vaultsForConversation } from '../commands/vaults.ts';
import type { Ctx } from '../context.ts';
import { budgetPausedSql } from '../costs/index.ts';
import { one, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { accountForAgent, loadProjectAccounts } from '../dispatcher/accounts.ts';
import { isProjectPaused } from '../dispatcher/project-hold.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { agentCapBlocked } from '../provider-keys/caps.ts';
import { notifyUsers } from '../push/notifier.ts';
import { standingOrdersForProjects } from '../queries/ledger.ts';
import { threadMessageById } from '../queries/threads.ts';
import { agentSpecFor } from '../runner-gateway/brief.ts';
import { orgReadRepos, projectReadRepos, referenceReadRepos } from '../runner-gateway/read-repos.ts';
import { localReadRepos } from '../runner-gateway/workstation-repos.ts';
import { delegationSpecFor } from '../sessions/delegate-grants.ts';
import { runtimeProblem, runtimeReports } from '../sessions/offer.ts';
import { playbookGrantKeys } from '../sessions/playbooks.ts';
import { workstationServesOrg } from '../simulation/fit.ts';
import { effectiveAgentRow } from '../workstations/model-route.ts';
import {
  backstopJobEvents,
  buildChatStart,
  type CeoInflightInfo,
  conversationHistory,
  loadTurn,
  replyData,
  resolveTurnModel,
  STALE_QUEUE_MS,
  workstationFullPower,
} from './ceo-turns.ts';
import { type MessageMarks, messageMarks, UNKNOWN_ORIGINAL } from './resend-marks.ts';
import {
  cutOffDecision,
  localToolsOf,
  profileReportCounts,
  rpcChangesState,
  toolChangesState,
} from './turn-retry.ts';

/** How long a direct chat cut off by a lost workstation waits for it to come back for its one retry. */
export const DIRECT_RETRY_WAIT_MS = 120_000;

/** A direct chat turn waiting for its workstation to come back, to be answered again once. */
interface PendingDirectRetry {
  userId: string;
  threadId: string;
  orgId: string;
  projectId: string | null;
  workstationId: string;
  messageId: string;
  body: string;
  /** The chat id of the turn that was cut off. */
  retryOf: string;
  deadline: number;
}

/** The stored body of a turn: all its text blocks, joined (the text before a tool call is not lost); else the final answer. */
function turnBody(msg: RunnerToServerOf<'chat.done'>): string {
  return (msg.segments && chatSegmentsText(msg.segments)) || msg.messageText;
}

/** `data.segments` of the agent message (absent from an older runner). */
function segmentData(msg: RunnerToServerOf<'chat.done'>): { segments?: ChatSegment[] } {
  return msg.segments?.length ? { segments: capChatSegments(msg.segments) } : {};
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

interface Inflight {
  chatId: string;
  threadId: string;
  userId: string;
  orgId: string;
  /** Set when the thread is tied to a project: its messages are visible to the project's members. */
  projectId: string | null;
  agentId: string;
  workstationId: string;
  startedAt: Date;
  /** A CEO owner or order turn: its state is also persisted in `ceo_turns`, so it survives a restart of the server. */
  ceo?: CeoInflightInfo;
  /** An @agent mention in a card comment (S-B2): `threadId` is the card, the answer is posted as a comment in its thread. */
  mention?: { mentionId: string; cardId: string; projectId: string; commentId: string; work?: boolean };
  /** Direct chat: the owner's message this turn answers (CEO turns read it from `ceo_turns`). */
  messageId?: string;
  body?: string;
  /** This turn is the automatic retry of that chat id (one retry per message). */
  retryOf?: string;
  /** A state-changing request or local tool was seen in this turn (CEO turns also persist it: `ceo_turns.acted_at`). */
  acted?: boolean;
  /** The turn may change the machine with local tools. */
  localTools?: boolean;
  /** The server watched the whole turn: started here, no connection gap, the runner reports every tool call. */
  observedAll?: boolean;
  /** GWP-729: the profile the runner reported in time ('full' | 'restricted'); absent: unknown. */
  profile?: CeoTurnProfile;
  /** GWP-729: a tool segment or a request of this turn was seen (a profile report after it is too late). */
  toolSeen?: boolean;
}

/** What a terminal chat frame produced, for the notification after the transaction committed. */
export interface ChatTerminal {
  /** A mention's turn: the commenter's chat window is not told. */
  silent?: boolean;
  userId: string;
  threadId: string;
  messageId?: string;
  /** The stored agent message, for the browser's `chat.done` (absent if it could not be read back). */
  message?: ThreadMessageDto;
  reason?: string;
  /** A CEO thread whose next queued message may start now. */
  ceoThread?: string;
  /** The turn was cut off before it did anything: it is being answered again (once). */
  retrying?: boolean;
  /** The turn ended without an answer for good: the thread marks this owner message. */
  notAnswered?: { messageId: string };
  /** A direct chat to start again after the notification. */
  directRetry?: Omit<PendingDirectRetry, 'deadline' | 'orgId' | 'projectId' | 'workstationId'>;
}

/**
 * Chat relay (docs/ARCHITECTURE.md section 14): browser `chat.send` -> runner `chat.start`; runner `chat.delta`/
 * `chat.done`/`chat.error` -> browser. One headless call per user message on the agent's workstation. If the
 * workstation is offline the user is told at once and nothing is queued. Each conversation is saved to its thread,
 * and the chat counts as a `chat` shift (tokens count toward the agent) that never claims a card.
 */
/** The result of a phone send: the stored message and turn, or why it was not sent. */
export interface PhoneSendResult {
  sent?: { messageId: string; turnId: string; queued: boolean };
  reason?: string;
}

export class ChatRelay {
  private readonly inflight = new Map<string, Inflight>();
  private readonly byThread = new Map<string, string>();
  /** Running (or being started) mentions per comment and per card; checked and taken in one synchronous step. */
  private readonly mentionsByComment = new Map<string, number>();
  private readonly mentionsByCard = new Map<string, number>();
  /** Cards a mention is working on (edit/shell) right now: one at a time, taken in the same synchronous step as the slot. */
  private readonly workingCards = new Set<string>();
  /** Direct chats cut off by a lost workstation, waiting for it to come back (by the cut-off chat id). */
  private readonly pendingDirect = new Map<string, PendingDirectRetry>();
  /** CEO conversations whose queue is being looked at: one start at a time, whatever triggered it. */
  private readonly draining = new Set<string>();
  /** Drains asked for while one was in flight (the home may have changed under it): it looks once more when done. */
  private readonly drainAgain = new Set<string>();

  constructor(private readonly ctx: Ctx) {}

  private tell(userId: string, msg: ServerToBrowser): void {
    this.ctx.services.browser.sendToUser(userId, msg);
  }

  private fail(userId: string, threadId: string, reason: string): void {
    this.tell(userId, { type: 'chat.error', threadId, reason });
  }

  private release(c: Inflight): void {
    if (this.inflight.delete(c.chatId) && c.mention) this.releaseMentionSlot(c.mention);
    if (this.byThread.get(c.threadId) === c.chatId) this.byThread.delete(c.threadId);
  }

  private releaseMentionSlot(m: { commentId: string; cardId: string; work?: boolean }): void {
    if (m.work) this.workingCards.delete(m.cardId);
    for (const [map, key] of [
      [this.mentionsByComment, m.commentId],
      [this.mentionsByCard, m.cardId],
    ] as const) {
      const n = (map.get(key) ?? 0) - 1;
      if (n > 0) map.set(key, n);
      else map.delete(key);
    }
  }

  /** `chat.send` from a browser. Errors are reported on the socket, never thrown. */
  async send(
    userId: string,
    msg: {
      threadId: string;
      body: string;
      clientMsgId: string;
      model?: ModelChoice | undefined;
      modelScope?: 'message' | 'thread' | undefined;
      resendOf?: string | undefined;
      pasted?: Array<{ start: number; end: number }> | undefined;
    },
  ): Promise<void> {
    const { ctx } = this;
    const loaded = await this.loadChatThread(userId, msg.threadId);
    if ('reason' in loaded) return this.fail(userId, msg.threadId, loaded.reason);
    const { row } = loaded;
    // "Send again" names a message of this thread by this user; anything else is dropped silently.
    const original = msg.resendOf
      ? await one(
          ctx.pool,
          `SELECT body, data FROM thread_messages WHERE id=$1 AND thread_id=$2 AND author_kind='user' AND author_user_id=$3`,
          [msg.resendOf, msg.threadId, userId],
        )
      : null;
    const resendOf = original ? msg.resendOf : undefined;
    // The server decides the paste marks of a re-sent text: the original's marks always apply (the request can only add),
    // changed text counts as pasted in full, and a named message that is not the sender's has nothing to copy, so all of
    // it counts as pasted.
    const marks = messageMarks(
      msg.resendOf ? (original ? { body: original.body, data: original.data } : UNKNOWN_ORIGINAL) : null,
      msg.body,
      msg.pasted,
    );
    if (row.role_key === 'ceo') return this.sendCeo(userId, row, { ...msg, resendOf }, marks);
    if (this.byThread.has(msg.threadId)) return this.fail(userId, msg.threadId, CHAT_ERROR.busy);
    const pre = await this.directPreflight(row);
    if ('reason' in pre) return this.fail(userId, msg.threadId, pre.reason);
    await this.beginDirect(row, pre.account, userId, msg.threadId, msg.body, {
      messageId: randomUUID(),
      clientMsgId: msg.clientMsgId,
      ...(resendOf ? { resendOf } : {}),
      marks,
    });
  }

  /**
   * A message the person typed in the Guildwise app on their phone, into their standing Ada chat. The same checks as a
   * browser send; the message is marked as from the phone and its turn is chat-only (`source: 'phone'`). Returns the
   * stored message, or the reason it was not sent.
   */
  async sendFromPhone(
    userId: string,
    threadId: string,
    msg: { body: string; clientMsgId: string; phoneKeyId: string },
  ): Promise<PhoneSendResult> {
    const out: PhoneSendResult = {};
    const loaded = await this.loadChatThread(userId, threadId);
    if ('reason' in loaded) return { reason: loaded.reason };
    if (loaded.row.role_key !== 'ceo') return { reason: CHAT_ERROR.unknownThread };
    await this.sendCeo(
      userId,
      loaded.row,
      { threadId, body: msg.body, clientMsgId: msg.clientMsgId },
      messageMarks(null, msg.body, undefined),
      { keyId: msg.phoneKeyId, out },
    );
    return out;
  }

  /** The chat thread of this user, with every right re-checked; or the reason it may not be used. */
  private async loadChatThread(userId: string, threadId: string): Promise<{ row: Row } | { reason: string }> {
    const { ctx } = this;
    const row = await one(
      ctx.pool,
      `SELECT a.*, t.kind AS thread_kind, t.project_id AS thread_project_id, t.card_id AS thread_card_id, p.key AS project_key, c.ref AS card_ref, c.worktree_path AS card_worktree_path, c.fields->>'externalRef' AS card_external_ref,
              t.model_override, t.dirs
         FROM threads t JOIN agents a ON a.id = t.agent_id
         LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN cards c ON c.id = t.card_id
        WHERE t.id = $1 AND t.kind IN ('chat','intake') AND t.created_by = $2 AND t.deleted_at IS NULL`,
      [threadId, userId],
    );
    if (!row) return { reason: CHAT_ERROR.unknownThread };
    // Rights are re-checked on every send: the thread outlives a removed membership, a re-homed agent or a
    // deactivated account (being its creator is not enough).
    const roleThread = row.thread_project_id
      ? await projectRole(ctx.pool, userId, row.thread_project_id)
      : null;
    const active = await one(ctx.pool, `SELECT 1 FROM users WHERE id=$1 AND status='active'`, [userId]);
    const mayDirect =
      canDirectAgentInOrg({
        orgRole: await orgRoleOf(ctx.pool, userId, row.org_id),
        sharesAllowedProject: await sharesAllowedProject(ctx.pool, userId, row),
      }) || (await ownsDevopsMachine(ctx.pool, userId, row));
    if (!active || !mayDirect || (row.thread_project_id && roleThread === null))
      return { reason: CHAT_ERROR.unknownThread };
    // Only the organization Owner talks to the CEO (it holds their rules and acts with their rights).
    const isCeo = row.role_key === 'ceo';
    if (isCeo && (await orgRoleOf(ctx.pool, userId, row.org_id)) !== 'owner')
      return { reason: CHAT_ERROR.unknownThread };
    // The DevOps engineer works through the CEO now (docs section 8): its old conversations are read-only.
    if (row.is_devops) return { reason: CHAT_ERROR.devopsViaCeo };
    // The standing "BA reports" chat (the BA's floor reports) is read-only now: the CEO writes the report.
    if (await one(ctx.pool, 'SELECT 1 FROM users WHERE ba_chat_thread_id=$1', [threadId]))
      return { reason: CHAT_ERROR.baReportsRetired };
    return { row };
  }

  /** The checks a direct chat makes before it starts; the account it runs on, or the reason it cannot start now. */
  private async directPreflight(row: Row): Promise<{ account: { key: string | null } } | { reason: string }> {
    const { ctx } = this;
    // A chat that belongs to a project an Owner or Admin paused does not start (nothing is saved or queued).
    if (row.thread_project_id && (await isProjectPaused(ctx.pool, row.thread_project_id)))
      return { reason: CHAT_ERROR.projectPaused };
    // Nothing is queued: an offline workstation is reported immediately and the message is not saved.
    if (row.status !== 'active' || !row.workstation_id || !ctx.services.runners.isOnline(row.workstation_id))
      return { reason: CHAT_ERROR.workstationOffline };
    // A simulation organization's agents only run on its simulated workstation, a real one never answers for it.
    if (!(await workstationServesOrg(ctx.pool, row.workstation_id, row.org_id)))
      return { reason: CHAT_ERROR.simulationWorkstation };
    // The agent's model would spend the organization's key of a provider whose monthly cap is reached.
    if (
      await agentCapBlocked(
        ctx.pool,
        { ...row, runtimes: await runtimeReports(ctx.pool, row.workstation_id) } as never,
        ctx.clock.now(),
      )
    )
      return { reason: CHAT_ERROR.providerCapReached };
    // A chat about a project's card runs on the account the project chose (not always main).
    const account = await this.chatAccount(row, row.thread_project_id, row.thread_card_id);
    if (!account) return { reason: CHAT_ERROR.accountUnavailable };
    return { account };
  }

  /**
   * Starts one direct chat turn. The first try stores the user's message; the automatic retry (`retryOf`) answers the same
   * stored message again and posts nothing new.
   */
  private async beginDirect(
    row: Row,
    account: { key: string | null },
    userId: string,
    threadId: string,
    body: string,
    opts: {
      messageId: string;
      clientMsgId?: string;
      resendOf?: string;
      /** The paste marks of the message (first try only; the retry posts no message). */
      marks?: MessageMarks;
      retryOf?: string;
    },
  ): Promise<void> {
    const { ctx } = this;
    const prior = await one(
      ctx.pool,
      `SELECT data->>'runtimeSessionId' AS sid FROM thread_messages
        WHERE thread_id = $1 AND author_kind = 'agent' AND data ? 'runtimeSessionId'
        ORDER BY created_at DESC, event_seq DESC LIMIT 1`,
      [threadId],
    );
    const chatId = randomUUID();
    const inflight: Inflight = {
      chatId,
      threadId,
      userId,
      orgId: row.org_id,
      projectId: row.thread_project_id ?? null,
      agentId: row.id,
      workstationId: row.workstation_id,
      startedAt: ctx.clock.now(),
      messageId: opts.messageId,
      body,
      ...(opts.retryOf ? { retryOf: opts.retryOf } : {}),
      acted: false,
      observedAll: await this.observesTools(row.workstation_id),
    };
    this.inflight.set(chatId, inflight);
    this.byThread.set(threadId, chatId);
    try {
      // the conversation before this message, for a runner that cannot resume the prior session
      const history = await conversationHistory(ctx.pool, threadId, {
        exclude: opts.messageId,
        agentName: String(row.name ?? 'You'),
        ownerName: 'User',
      });
      await ctx.store.append([
        ...(opts.retryOf
          ? []
          : [
              {
                streamId: streamId.thread(threadId),
                event: {
                  type: 'ThreadMessagePosted' as const,
                  payload: {
                    threadId,
                    messageId: opts.messageId,
                    ...(row.thread_card_id ? { cardId: row.thread_card_id } : {}),
                    authorKind: 'user' as const,
                    authorUserId: userId,
                    kind: 'chat' as const,
                    body,
                    data: {
                      clientMsgId: opts.clientMsgId,
                      ...(opts.resendOf ? { resendOf: opts.resendOf } : {}),
                      ...opts.marks,
                    },
                  },
                },
                actor: userActor(userId),
                scope: row.thread_project_id
                  ? projectScope(row.org_id, row.thread_project_id)
                  : orgScope(row.org_id),
              },
            ]),
        {
          streamId: streamId.shift(chatId),
          event: {
            type: 'ShiftStarted',
            payload: {
              shiftId: chatId,
              agentId: row.id,
              workstationId: row.workstation_id,
              ...(row.thread_card_id ? { cardId: row.thread_card_id } : {}),
              kind: 'chat',
              runtime: row.runtime,
              model: row.model,
              overflow: false,
              chatUserId: userId,
              ...(row.thread_project_id ? { projectId: row.thread_project_id } : {}),
              ...(account.key ? { accountKey: account.key } : {}),
            },
          },
          actor: runnerActor(row.workstation_id),
          scope: orgScope(row.org_id),
        },
      ]);
      const sent = await this.sendChatStart(row, inflight, body, {
        ...(prior?.sid ? { resumeSessionId: prior.sid as string } : {}),
        ...(history ? { history } : {}),
        userId,
        ...(account.key ? { account: account.key } : {}),
      });
      if (!sent) await this.finish(inflight, 'rejected', CHAT_ERROR.workstationOffline);
    } catch (err) {
      ctx.log.error({ err }, 'chat.send failed');
      await this.finish(inflight, 'crashed', CHAT_ERROR.runnerError).catch(() => {});
    }
  }

  /** Does this workstation's runner report every tool call of a chat turn (`CHAT_ACTIVITY_CAPABILITY`)? */
  private async observesTools(workstationId: string): Promise<boolean> {
    const r = await one(
      this.ctx.pool,
      'SELECT $2 = ANY(capabilities) AS on FROM workstation_capabilities WHERE workstation_id=$1',
      [workstationId, CHAT_ACTIVITY_CAPABILITY],
    );
    return r?.on === true;
  }

  /**
   * Builds the `chat.start` of one turn (the project's repositories, the card's worktree, vaults, standing orders, the agent's
   * grants) and sends it to the agent's workstation. `mention` turns (an @agent in a card comment) get no delegation and no
   * playbook grants: they are small, read-only tasks.
   */
  private async sendChatStart(
    row: Row,
    c: Inflight,
    message: string,
    opts: { resumeSessionId?: string; history?: string; userId: string; account?: string },
  ): Promise<boolean> {
    const { ctx } = this;
    const userId = opts.userId;
    const chatId = c.chatId;
    const intake = await intakeContext(ctx, c.threadId);
    // A chat about a project may read the project's own clones and its reference repositories (when this workstation has
    // them); the DevOps engineer reads anywhere anyway.
    // The business analyst never reads code (#47): the Architect investigates the repositories, the BA specifies. A BA chat
    // gets no repository at all, neither the project's, the reference repositories nor a card's worktree.
    const readsCode = row.role_key !== BA_ROLE_KEY && row.role_key !== 'ceo';
    // A mention (an @agent in a card comment) reads the card's own project only: no reference repositories, no organization
    // repositories and no MCP servers, whatever the agent's role could otherwise reach (any member's comment can start one).
    const isMention = !!c.mention;
    const readRepos: ReadRepo[] =
      row.thread_project_id && readsCode
        ? [
            ...(await projectReadRepos(ctx.pool, row.thread_project_id)),
            ...(isMention ? [] : await referenceReadRepos(ctx.pool, row.thread_project_id)),
          ]
        : [];
    // A role with `readOrgRepos` (the architect) also reads every repository of the organization (read-only).
    if (readsCode && !isMention && row.permissions?.readOrgRepos === true) {
      const seen = new Set(readRepos.map((r) => r.repoId));
      for (const r of await orgReadRepos(ctx.pool, row.org_id, userId))
        if (!seen.has(r.repoId)) readRepos.push(r);
    }
    const localRepos =
      row.thread_project_id && readsCode
        ? await localReadRepos(ctx.pool, row.thread_project_id, row.workstation_id)
        : [];
    // A chat with no project yet (an intake chat maps the ticket to a project during the chat) gets the servers granted
    // to the organization's projects this user belongs to; the agent's own mcp:<server> permission still applies.
    const mcpGranted = isMention
      ? []
      : row.thread_project_id
        ? await grantedMcpServers(ctx.pool, row.thread_project_id)
        : await orgGrantedMcpServers(ctx.pool, row.org_id, userId);
    // The knowledge vaults this chat may read (read-only): for a project, the set a card shift of it reads (its own vault
    // and, on Owner/Admin workstations, the organization's); `vault` stays the one writes go to.
    const { primary: vault, all: readVaults } = await vaultsForConversation(ctx.pool, {
      orgId: row.org_id,
      projectId: row.thread_project_id,
      workstationId: row.workstation_id,
    });
    // Standing orders bind every agent in a conversation (backlog #75).
    const orders = await standingOrdersForProjects(
      ctx.pool,
      row.org_id,
      row.thread_project_id ? [row.thread_project_id] : [],
    );
    // The project's code graph (read-only `aom graph` verbs), when it has one.
    const graph = row.thread_project_id
      ? await graphScopeFor(ctx, row.thread_project_id, row.thread_card_id)
      : undefined;
    const context: ChatContext = {
      ...(orders.length > 0 ? { standingOrders: orders } : {}),
      orgId: row.org_id,
      ...(row.thread_project_id ? { projectId: row.thread_project_id, projectKey: row.project_key } : {}),
      ...(row.thread_card_id ? { cardId: row.thread_card_id, cardRef: row.card_ref } : {}),
      ...(row.thread_card_id && typeof row.card_external_ref === 'string' && row.card_external_ref
        ? { cardExternalRef: row.card_external_ref }
        : {}),
      ...(readsCode && row.thread_card_id && row.card_worktree_path
        ? { cardWorktreePath: row.card_worktree_path }
        : {}),
      ...(readRepos.length > 0 ? { readRepos } : {}),
      ...(localRepos.length > 0 ? { localReadRepos: localRepos } : {}),
      ...(mcpGranted.length > 0 ? { mcpServers: mcpGranted } : {}),
      ...(vault ? { vault } : {}),
      ...(readVaults.length > 1 ? { vaults: readVaults } : {}),
      ...(graph ? { graph } : {}),
      ...(intake ? { intake } : {}),
      // The BA drafts cards here: it names priorities by the board's own labels, never by guessed numbers.
      ...(row.role_key === BA_ROLE_KEY
        ? { priorityScale: await boardPriorityScale(ctx.pool, row.thread_project_id) }
        : {}),
    };
    const baseSpec = await agentSpecFor(ctx, row);
    // Read-only is enforced in what is sent, not only in the prompt: the tools, writable paths, commits, browser and
    // organization-wide reads of a mention's turn are cut down to reading the card's project.
    // A mention that may work (the commenter could grant edit/shell and the role has them) keeps the role's edit and shell, its
    // writable paths and its commit right; it never gets the web, a browser, MCP servers or organization-wide reads.
    const mentionWork = c.mention?.work === true;
    const agentSpec = isMention
      ? {
          ...baseSpec,
          permissions: {
            ...baseSpec.permissions,
            allowedTools: mentionToolsFor(baseSpec.permissions.allowedTools, { work: mentionWork }),
            ...(mentionWork ? {} : { writableGlobs: [], mayCommit: false }),
            browser: false,
            readOrgRepos: false,
          },
        }
      : baseSpec;
    // What this turn could change on the machine without a request the server sees (unknown tools count as changes).
    c.localTools =
      agentSpec.isDevops === true ||
      agentSpec.permissions.browser === true ||
      mcpGranted.length > 0 ||
      agentSpec.permissions.allowedTools.some((t) => t !== 'read' && t !== 'web');
    const playbookGrants = c.mention ? [] : await playbookGrantKeys(ctx.pool, agentSpec.agentId);
    const delegation =
      c.mention || agentSpec.isDevops || agentSpec.roleKey === 'ceo'
        ? undefined
        : await delegationSpecFor(ctx.pool, 'agent', agentSpec.agentId);
    // T10: a DevOps chat's guard enforces this workstation's switches, as in its shifts
    const devopsAccess = agentSpec.isDevops
      ? DevOpsAccessSchema.parse(
          (await one(ctx.pool, 'SELECT devops_access FROM workstations WHERE id=$1', [row.workstation_id]))
            ?.devops_access ?? {},
        )
      : undefined;
    return ctx.services.runners.send(
      row.workstation_id,
      'chat.start',
      {
        chatId,
        threadId: c.threadId,
        agent: agentSpec,
        message,
        ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
        ...(opts.history ? { history: opts.history } : {}),
        context,
        ...(devopsAccess ? { devopsAccess } : {}),
        ...(playbookGrants.length ? { playbookGrants } : {}),
        ...(delegation ? { delegation } : {}),
        ...(opts.account ? { account: { key: opts.account } } : {}),
        ...(mentionWork ? { mentionWork: true } : {}),
      },
      ctx.clock.now(),
    );
  }

  // ------------------------------------------------------------------------------------------ the CEO's turns

  /**
   * The owner's message to the CEO (docs/design/ceo-front-door.md section 5). The turn is persisted (`ceo_turns`) before it is
   * sent, so a restart of the server loses nothing; an offline workstation queues the message instead of failing it.
   */
  private async sendCeo(
    userId: string,
    row: Row,
    msg: {
      threadId: string;
      body: string;
      clientMsgId: string;
      model?: ModelChoice | undefined;
      modelScope?: 'message' | 'thread' | undefined;
      resendOf?: string | undefined;
      pasted?: Array<{ start: number; end: number }> | undefined;
    },
    marks: MessageMarks,
    phone?: { keyId: string; out: PhoneSendResult },
  ): Promise<void> {
    const { ctx } = this;
    // A phone send reports its result to the caller; the browser is told on its socket, as always.
    const fail = (userId: string, threadId: string, reason: string): void => {
      if (phone) phone.out.reason = reason;
      else this.fail(userId, threadId, reason);
    };
    const running = await one(
      ctx.pool,
      `SELECT * FROM ceo_turns WHERE thread_id=$1 AND status='running' LIMIT 1`,
      [msg.threadId],
    );
    if (this.byThread.has(msg.threadId) || running) return fail(userId, msg.threadId, CHAT_ERROR.busy);
    const ceo = await loadCeo(ctx.pool, row.org_id);
    if (!ceo?.enabled || ceo.agentId !== row.id) return fail(userId, msg.threadId, CHAT_ERROR.unknownThread);
    if (row.status !== 'active') return fail(userId, msg.threadId, CHAT_ERROR.workstationOffline);
    // The CEO's computer was removed: the message waits (it is not refused) and goes out once the CEO has a computer
    // again. A CEO that never had a computer still refuses, as before.
    const removed = (await ceoHome(ctx.pool, row.id as string, ctx.clock.now()))?.state === 'removed';
    const homeId = removed ? null : ((row.workstation_id as string | null) ?? null);
    if (!removed && !homeId) return fail(userId, msg.threadId, CHAT_ERROR.workstationOffline);
    if (homeId && !(await workstationServesOrg(ctx.pool, homeId, row.org_id)))
      return fail(userId, msg.threadId, CHAT_ERROR.simulationWorkstation);
    // The model: this message's choice, else the conversation's, else the default. `thread` scope makes the choice stick.
    const threadChoice = msg.modelScope === 'thread' && msg.model ? msg.model : undefined;
    const reports = homeId ? await runtimeReports(ctx.pool, homeId) : [];
    // A model picked in this request must be one the workstation can run (installed, its provider's key or backend there).
    const picked = threadChoice ?? msg.model;
    if (homeId && picked && runtimeProblem(reports, picked))
      return fail(userId, msg.threadId, CHAT_ERROR.unknownModel);
    const resolved = resolveTurnModel(
      row,
      threadChoice ? { ...row, model_override: threadChoice } : row,
      ceo.settings.models.chat,
      msg.modelScope === 'thread' ? undefined : msg.model,
      reports,
    );
    if (!resolved) return fail(userId, msg.threadId, CHAT_ERROR.unknownModel);
    const online = !!homeId && ctx.services.runners.isOnline(homeId);
    const waiting = await one(
      ctx.pool,
      `SELECT 1 FROM ceo_turns WHERE thread_id=$1 AND status='queued' LIMIT 1`,
      [msg.threadId],
    );
    const queued = !online || !!waiting;
    const turnId = randomUUID();
    const messageId = randomUUID();
    const events: AppendInput[] = [
      ...(threadChoice
        ? [
            {
              streamId: streamId.thread(msg.threadId),
              event: {
                type: 'ChatThreadModelSet' as const,
                payload: { threadId: msg.threadId, choice: threadChoice, by: userId },
              },
              actor: userActor(userId),
              scope: orgScope(row.org_id),
            },
          ]
        : []),
      {
        streamId: streamId.thread(msg.threadId),
        event: {
          type: 'ThreadMessagePosted',
          payload: {
            threadId: msg.threadId,
            messageId,
            authorKind: 'user',
            authorUserId: userId,
            kind: 'chat',
            body: msg.body,
            data: {
              clientMsgId: msg.clientMsgId,
              turnId,
              ...(queued ? { queued: true } : {}),
              ...(resolved.source === 'message' ? { model: resolved.choice } : {}),
              ...(msg.resendOf ? { resendOf: msg.resendOf } : {}),
              ...marks,
              ...(phone ? { via: 'phone', phoneKeyId: phone.keyId } : {}),
            },
          },
        },
        actor: userActor(userId),
        scope: orgScope(row.org_id),
      },
      {
        streamId: streamId.ceo(row.org_id),
        event: {
          type: 'CeoTurnQueued',
          payload: {
            turnId,
            orgId: row.org_id,
            threadId: msg.threadId,
            messageId,
            mode: 'owner',
            model: resolved.choice,
            ...(homeId ? { workstationId: homeId } : {}),
            queued,
            // Only the signed-in owner's browser session marks a turn as typed by the owner; a phone turn is chat-only.
            source: phone ? 'phone' : 'web_session',
          },
        },
        actor: userActor(userId),
        scope: orgScope(row.org_id),
      },
    ];
    try {
      await ctx.store.append(events);
    } catch (err) {
      ctx.log.error({ err }, 'ceo chat.send failed');
      return fail(userId, msg.threadId, CHAT_ERROR.runnerError);
    }
    if (phone) phone.out.sent = { messageId, turnId, queued };
    if (queued) {
      if (phone) return;
      const ws = homeId
        ? await one(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [homeId])
        : undefined;
      this.tell(userId, {
        type: 'chat.queued',
        threadId: msg.threadId,
        clientMsgId: msg.clientMsgId,
        ...(ws?.name ? { workstationName: ws.name as string } : {}),
        ...(removed ? { removed: true } : {}),
      });
      void notifyUsers(ctx, [userId], {
        category: 'chat_replies',
        subject: `ceo-queue:${msg.threadId}`,
        state: turnId,
        title: 'Queued',
        body: removed
          ? `Queued: ${row.name} answers once ${row.name} has a computer again`
          : `Queued: ${row.name} answers when ${ws?.name ?? 'the computer'} is back`,
        url: '/ceo',
        priority: 'normal',
        orgId: row.org_id,
      }).catch(() => {});
      return;
    }
    await this.startCeoTurn(turnId, userId, msg.body);
  }

  /** Sends one persisted turn to its workstation. A refusal ends the turn (the owner sees the error). */
  async startCeoTurn(
    turnId: string,
    userId: string,
    message: string,
    order?: { entryId: string; hash: string },
  ): Promise<boolean> {
    const { ctx } = this;
    const turn = await loadTurn(ctx.pool, turnId);
    if (!turn || (turn.status !== 'queued' && turn.status !== 'running')) return false;
    const agent = await one(
      ctx.pool,
      `SELECT a.* FROM agents a JOIN ceo_settings c ON c.agent_id = a.id WHERE c.org_id=$1`,
      [turn.org_id],
    );
    const thread = await one(ctx.pool, 'SELECT * FROM threads WHERE id=$1', [turn.thread_id]);
    const fail = async (reason: string, status: 'failed' = 'failed') => {
      // the retry of a cut-off turn that cannot start: the message was not answered (no third try)
      const gaveUp = turn.mode === 'owner' && !!turn.retry_of && !!turn.message_id;
      await ctx.store
        .append([
          this.turnFinished(turn, status, reason, gaveUp ? { notAnswered: true } : {}),
          ...(gaveUp ? [this.ceoNotAnsweredEvent(turn, reason)] : []),
        ])
        .catch(() => {});
      if (gaveUp) this.tellNotAnswered(userId, turn.thread_id, reason, turn.message_id);
      else this.fail(userId, turn.thread_id, reason);
      return false;
    };
    if (!agent || !thread) return fail(CHAT_ERROR.unknownThread);
    // Full power is the Owner's: a message whose author is not the Owner NOW (he transferred the organization while it
    // waited in the queue) is dropped, never run on the new Owner's machine.
    if (turn.mode === 'owner' && userId !== (await orgOwnerId(ctx.pool, turn.org_id))) {
      await ctx.store
        .append([
          this.turnFinished(turn, 'dropped', 'the author is no longer the Owner of this organization'),
        ])
        .catch(() => {});
      this.fail(
        userId,
        turn.thread_id,
        'This message was not sent: you are no longer the Owner of this organization.',
      );
      return false;
    }
    const plan = await buildChatStart(ctx, { turn, agent, thread }, { message, ...(order ? { order } : {}) });
    if (!plan.ok)
      return fail(
        plan.reason === 'offline'
          ? CHAT_ERROR.workstationOffline
          : plan.reason === 'refused'
            ? plan.message
            : CHAT_ERROR.runnerError,
      );
    // Full power (the server sent ceoMode and the machine owner switched it on): the turn may change the machine itself.
    // A phone turn is sent restricted: it has no local tools, whatever the computer's switch says.
    const localTools =
      !plan.degraded && !plan.restricted && (await workstationFullPower(ctx.pool, plan.workstationId));
    const inflight: Inflight = {
      chatId: turn.id,
      threadId: turn.thread_id,
      userId,
      orgId: turn.org_id,
      projectId: null,
      agentId: agent.id,
      workstationId: plan.workstationId,
      startedAt: ctx.clock.now(),
      ceo: plan.info,
      ...(turn.retry_of ? { retryOf: turn.retry_of as string } : {}),
      acted: false,
      localTools,
      observedAll: await this.observesTools(plan.workstationId),
    };
    this.inflight.set(turn.id, inflight);
    this.byThread.set(turn.thread_id, turn.id);
    try {
      await ctx.store.append([
        {
          streamId: streamId.shift(turn.id),
          event: {
            type: 'ShiftStarted',
            payload: {
              shiftId: turn.id,
              agentId: agent.id,
              workstationId: plan.workstationId,
              kind: 'chat',
              runtime: plan.model.runtime,
              model: plan.model.model,
              overflow: false,
              mode: turn.mode,
            },
          },
          actor: runnerActor(plan.workstationId),
          scope: orgScope(turn.org_id),
        },
        {
          streamId: streamId.ceo(turn.org_id),
          event: {
            type: 'CeoTurnStarted',
            payload: {
              turnId: turn.id,
              orgId: turn.org_id,
              threadId: turn.thread_id,
              workstationId: plan.workstationId,
              model: plan.model,
              localTools,
            },
          },
          actor: SYSTEM_ACTOR,
          scope: orgScope(turn.org_id),
        },
      ]);
      const sent = ctx.services.runners.send(
        plan.workstationId,
        'chat.start',
        plan.payload as never,
        ctx.clock.now(),
      );
      if (!sent) {
        await this.finishCeo(inflight, 'rejected', CHAT_ERROR.workstationOffline);
        return false;
      }
      return true;
    } catch (err) {
      ctx.log.error({ err }, 'ceo turn start failed');
      await this.finishCeo(inflight, 'crashed', CHAT_ERROR.runnerError).catch(() => {});
      return false;
    }
  }

  private turnFinished(
    turn: Row,
    status: 'done' | 'failed' | 'dropped',
    error?: string,
    extra: {
      degraded?: string;
      toolCounts?: ToolCounts;
      model?: ModelChoice;
      permissionMode?: 'bypass' | 'auto';
      commands?: string[];
      notAnswered?: boolean;
    } = {},
  ): AppendInput {
    return {
      streamId: streamId.ceo(turn.org_id),
      event: {
        type: 'CeoTurnFinished',
        payload: {
          turnId: turn.id,
          orgId: turn.org_id,
          threadId: turn.thread_id,
          status,
          ...(error ? { error: error.slice(0, 500) } : {}),
          ...(extra.degraded ? { degraded: extra.degraded } : {}),
          ...(extra.toolCounts ? { toolCounts: extra.toolCounts } : {}),
          ...(extra.model ? { model: extra.model } : {}),
          ...(extra.permissionMode ? { permissionMode: extra.permissionMode } : {}),
          ...(extra.commands?.length ? { commands: extra.commands } : {}),
          ...(extra.notAnswered ? { notAnswered: true } : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(turn.org_id),
    };
  }

  /** A turn the server holds as running (after a restart): rebuilt from `ceo_turns`. */
  private async hydrate(chatId: string, workstationId: string): Promise<Inflight | undefined> {
    const turn = await loadTurn(this.ctx.pool, chatId);
    if (!turn || turn.status !== 'running' || turn.workstation_id !== workstationId) return undefined;
    const agent = await one(
      this.ctx.pool,
      `SELECT a.id FROM agents a JOIN ceo_settings c ON c.agent_id = a.id WHERE c.org_id=$1`,
      [turn.org_id],
    );
    if (!agent) return undefined;
    const owner = await orgOwnerId(this.ctx.pool, turn.org_id);
    const c: Inflight = {
      chatId,
      threadId: turn.thread_id,
      userId: owner,
      orgId: turn.org_id,
      projectId: null,
      agentId: agent.id,
      workstationId,
      startedAt: new Date(turn.started_at ?? turn.queued_at),
      ceo: {
        mode: turn.mode,
        model: turn.model,
        queuedAt: new Date(turn.queued_at),
        messageId: turn.message_id ?? null,
        orderEntryId: turn.order_entry_id ?? null,
        orderVersionHash: turn.order_version_hash ?? null,
        runtimeSessionStartedAt: new Date(turn.started_at ?? turn.queued_at),
        cwd: '',
      },
      ...(turn.retry_of ? { retryOf: turn.retry_of as string } : {}),
      acted: turn.acted_at != null,
      localTools: localToolsOf(turn.reported_profile, turn.local_tools),
      ...(turn.reported_profile ? { profile: turn.reported_profile as CeoTurnProfile } : {}),
      // rebuilt after a restart of the server: what happened meanwhile was not watched
      observedAll: false,
    };
    this.inflight.set(chatId, c);
    this.byThread.set(c.threadId, chatId);
    return c;
  }

  private async applyCeoDone(
    c: Inflight,
    msg: RunnerToServerOf<'chat.done'>,
    tx: Tx,
  ): Promise<ChatTerminal | undefined> {
    const info = c.ceo as CeoInflightInfo;
    const turn = await loadTurn(tx, c.chatId);
    if (!turn) return undefined;
    const messageId = randomUUID();
    const durationMs = Math.max(0, this.ctx.clock.now().getTime() - c.startedAt.getTime());
    const waitedMs = turn.queued
      ? Math.max(0, new Date(turn.started_at ?? c.startedAt).getTime() - new Date(turn.queued_at).getTime())
      : undefined;
    const events: AppendInput[] = [
      {
        streamId: streamId.thread(c.threadId),
        event: {
          type: 'ThreadMessagePosted',
          payload: {
            threadId: c.threadId,
            messageId,
            authorKind: 'agent',
            authorAgentId: c.agentId,
            kind: 'chat',
            body: turnBody(msg),
            data: {
              ...replyData(msg, info, waitedMs),
              ...segmentData(msg),
              ...(turn.mode === 'owner' ? await deskTurnData(tx, turn.id) : {}),
            },
          },
        },
        actor: agentActor(c.agentId),
        scope: orgScope(c.orgId),
      },
      this.shiftEnded(c, 'reported', msg.usage),
      this.turnFinished(turn, 'done', undefined, {
        ...(msg.degraded ? { degraded: msg.degraded } : {}),
        ...(msg.toolCounts ? { toolCounts: msg.toolCounts } : {}),
        ...(msg.permissionMode ? { permissionMode: msg.permissionMode } : {}),
        ...(turn.mode === 'owner' && msg.commands?.length
          ? { commands: summarizeCommandTexts(msg.commands) }
          : {}),
        model: info.model,
      }),
      ...(await backstopJobEvents(this.ctx, turn, {
        toolCounts: msg.toolCounts,
        usage: msg.usage,
        durationMs,
        model: info.model.model,
      })),
      ...(await closePendingForTurn(tx, turn)),
    ];
    if (turn.mode === 'order' && turn.order_entry_id) {
      // Only first words and counts are kept (an older runner sends the full text; it is reduced here).
      const commands = summarizeCommandTexts([...(turn.order_commands ?? []), ...(msg.commands ?? [])]);
      events.push({
        streamId: streamId.ceo(c.orgId),
        event: {
          type: 'CeoOrderTurnFinished',
          payload: {
            turnId: turn.id,
            orgId: c.orgId,
            entryId: turn.order_entry_id,
            versionHash: turn.order_version_hash,
            outcome: turn.order_outcome ?? 'done',
            summary: turn.order_summary ?? msg.messageText.slice(0, 1500),
            commands,
            ...(turn.order_ask ? { ask: turn.order_ask } : {}),
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(c.orgId),
      });
    }
    await this.ctx.store.append(events, { tx });
    this.release(c);
    const message = await threadMessageById(tx, messageId);
    return {
      userId: c.userId,
      threadId: c.threadId,
      messageId,
      ...(message ? { message } : {}),
      ceoThread: c.threadId,
    };
  }

  private async applyCeoError(
    c: Inflight,
    msg: RunnerToServerOf<'chat.error'>,
    tx: Tx,
  ): Promise<ChatTerminal | undefined> {
    const turn = await loadTurn(tx, c.chatId);
    if (!turn) return undefined;
    // What Ada already did on the Desk in this turn stays visible: the read-back is posted even though the turn failed.
    const desk = turn.mode === 'owner' ? (await deskTurnData(tx, turn.id)).desk : undefined;
    const deskMessageId = desk ? randomUUID() : undefined;
    // A turn cut off without an answer (not the owner's Stop): once more if it did nothing, else marked not answered.
    const cutOff = turn.mode === 'owner' && msg.error !== 'cancelled' && !!turn.message_id;
    const decision = cutOff ? this.ceoDecision(c, turn) : undefined;
    const online = this.ctx.services.runners.isOnline(c.workstationId);
    const retryId = randomUUID();
    const events: AppendInput[] = [
      ...(desk && deskMessageId
        ? [
            {
              streamId: streamId.thread(c.threadId),
              event: {
                type: 'ThreadMessagePosted' as const,
                payload: {
                  threadId: c.threadId,
                  messageId: deskMessageId,
                  authorKind: 'agent' as const,
                  authorAgentId: c.agentId,
                  kind: 'chat' as const,
                  body: DESK_TURN_FAILED_BODY,
                  data: { desk },
                },
              },
              actor: agentActor(c.agentId),
              scope: orgScope(c.orgId),
            },
          ]
        : []),
      this.shiftEnded(c, msg.error === 'cancelled' ? 'stopped' : 'crashed'),
      this.turnFinished(turn, 'failed', msg.error, decision === 'not_answered' ? { notAnswered: true } : {}),
      ...(await closePendingForTurn(tx, turn)),
      ...(decision === 'retry' ? [this.ceoRetryQueued(turn, retryId, !online)] : []),
      ...(decision === 'not_answered' ? [this.ceoNotAnsweredEvent(turn, msg.error)] : []),
    ];
    if (turn.mode === 'order' && turn.order_entry_id)
      events.push({
        streamId: streamId.ceo(c.orgId),
        event: {
          type: 'CeoOrderTurnFinished',
          payload: {
            turnId: turn.id,
            orgId: c.orgId,
            entryId: turn.order_entry_id,
            versionHash: turn.order_version_hash,
            outcome: 'failed',
            summary: msg.error.slice(0, 1000),
            commands: turn.order_commands ?? [],
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(c.orgId),
      });
    await this.ctx.store.append(events, { tx });
    this.release(c);
    return {
      userId: c.userId,
      threadId: c.threadId,
      reason: msg.error,
      ceoThread: c.threadId,
      ...(decision === 'retry' ? { retrying: true } : {}),
      ...(decision === 'not_answered' ? { notAnswered: { messageId: turn.message_id as string } } : {}),
    };
  }

  /** What to do with a CEO owner turn that ended without an answer. Unknown facts count as an action. */
  private ceoDecision(c: Inflight | undefined, turn: Row): 'retry' | 'not_answered' {
    return cutOffDecision({
      ownerTurn: turn.mode === 'owner',
      isRetry: turn.retry_of != null,
      acted: c?.acted === true || turn.acted_at != null,
      localTools: c?.localTools ?? localToolsOf(turn.reported_profile, turn.local_tools),
      observedAll: c?.observedAll === true,
    });
  }

  /** The one automatic retry of a cut-off turn: the same message, in the failed turn's place in the queue. */
  private ceoRetryQueued(turn: Row, retryId: string, queued: boolean): AppendInput {
    return {
      streamId: streamId.ceo(turn.org_id),
      event: {
        type: 'CeoTurnQueued',
        payload: {
          turnId: retryId,
          orgId: turn.org_id,
          threadId: turn.thread_id,
          messageId: turn.message_id,
          mode: 'owner',
          model: turn.model,
          ...(turn.workstation_id ? { workstationId: turn.workstation_id } : {}),
          queued,
          retryOf: turn.id,
          // the retry answers the same message, so it keeps where that message was typed
          ...(turn.source === 'web_session' || turn.source === 'phone'
            ? { source: turn.source as 'web_session' | 'phone' }
            : {}),
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(turn.org_id),
    };
  }

  private ceoNotAnsweredEvent(turn: Row, reason: string): AppendInput {
    return this.notAnsweredEvent({
      threadId: turn.thread_id,
      orgId: turn.org_id,
      projectId: null,
      messageId: turn.message_id,
      reason,
      turnId: turn.id,
    });
  }

  /** The system message that marks an owner message as not answered (the web shows the notice and "Send again"). */
  private notAnsweredEvent(a: {
    threadId: string;
    orgId: string;
    projectId: string | null;
    messageId: string;
    reason: string;
    turnId?: string;
  }): AppendInput {
    return {
      streamId: streamId.thread(a.threadId),
      event: {
        type: 'ThreadMessagePosted',
        payload: {
          threadId: a.threadId,
          messageId: randomUUID(),
          authorKind: 'system',
          kind: 'chat',
          body: `${NOT_ANSWERED_TEXT}.`,
          data: {
            notAnswered: {
              messageId: a.messageId,
              reason: a.reason.slice(0, 300),
              ...(a.turnId ? { turnId: a.turnId } : {}),
            },
          },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: a.projectId ? projectScope(a.orgId, a.projectId) : orgScope(a.orgId),
    };
  }

  private tellNotAnswered(userId: string, threadId: string, reason: string, messageId: string): void {
    this.tell(userId, { type: 'chat.error', threadId, reason, notAnswered: true, messageId });
  }

  private async finishCeo(
    c: Inflight,
    outcome: 'rejected' | 'crashed' | 'lost',
    reason: string,
  ): Promise<void> {
    this.release(c);
    const turn = await loadTurn(this.ctx.pool, c.chatId);
    // the retry of a cut-off turn that fails at its start: not answered (no third try)
    const gaveUp = !!turn && turn.mode === 'owner' && !!turn.retry_of && !!turn.message_id;
    await this.ctx.store.append([
      this.shiftEnded(c, outcome),
      ...(turn ? [this.turnFinished(turn, 'failed', reason, gaveUp ? { notAnswered: true } : {})] : []),
      ...(turn && gaveUp ? [this.ceoNotAnsweredEvent(turn, reason)] : []),
    ]);
    if (turn && gaveUp) this.tellNotAnswered(c.userId, c.threadId, reason, turn.message_id);
    else this.fail(c.userId, c.threadId, reason);
  }

  /**
   * The oldest queued message of a CEO conversation starts when nothing runs and the CEO's current home is active and
   * online (the turn runs there, whichever computer it was queued for). One drain per conversation at a time.
   */
  async drainThread(threadId: string): Promise<void> {
    if (this.byThread.has(threadId)) return;
    if (this.draining.has(threadId)) {
      this.drainAgain.add(threadId);
      return;
    }
    this.draining.add(threadId);
    try {
      do {
        this.drainAgain.delete(threadId);
        await this.drainThreadOnce(threadId);
      } while (this.drainAgain.has(threadId) && !this.byThread.has(threadId));
    } finally {
      this.draining.delete(threadId);
      this.drainAgain.delete(threadId);
    }
  }

  private async drainThreadOnce(threadId: string): Promise<void> {
    const { ctx } = this;
    if (this.byThread.has(threadId)) return;
    const running = await one(ctx.pool, `SELECT 1 FROM ceo_turns WHERE thread_id=$1 AND status='running'`, [
      threadId,
    ]);
    if (running) return;
    const next = await one(
      ctx.pool,
      `SELECT * FROM ceo_turns WHERE thread_id=$1 AND status='queued' AND mode='owner' AND queued_at > $2
        ORDER BY queued_at LIMIT 1`,
      [threadId, new Date(ctx.clock.now().getTime() - STALE_QUEUE_MS)],
    );
    if (!next) return;
    // every waiting message (a retry too) waits for the CEO's current home: it runs there, not on the computer it was
    // queued for, which may be gone
    const home = await one(
      ctx.pool,
      `SELECT ws.id FROM ceo_settings c JOIN agents a ON a.id = c.agent_id
         JOIN workstations ws ON ws.id = a.workstation_id AND ws.status = 'active'
        WHERE c.org_id = $1`,
      [next.org_id],
    );
    if (!home || !ctx.services.runners.isOnline(home.id as string)) return;
    const msg = next.message_id
      ? await one(ctx.pool, 'SELECT body, author_user_id FROM thread_messages WHERE id=$1', [next.message_id])
      : undefined;
    if (!msg) {
      await ctx.store.append([this.turnFinished(next, 'dropped', 'the message is gone')]);
      return;
    }
    await this.startCeoTurn(next.id, msg.author_user_id as string, msg.body as string);
  }

  /**
   * A workstation (re)connected: queued messages of the CEOs that live on it go out, in order, and direct chats cut off by the
   * lost connection are answered again (the runner stopped them; `held` are the chats it still runs).
   */
  async onReconnect(workstationId: string, held: string[] = []): Promise<void> {
    for (const [chatId, p] of [...this.pendingDirect]) {
      if (p.workstationId !== workstationId || held.includes(chatId)) continue;
      this.pendingDirect.delete(chatId);
      await this.startDirectRetry(p).catch((err) => this.ctx.log.error({ err }, 'direct chat retry failed'));
    }
    const threads = await rows(
      this.ctx.pool,
      `SELECT DISTINCT t.thread_id FROM ceo_turns t
        WHERE t.status='queued' AND t.mode='owner'
          AND (t.workstation_id=$1 OR EXISTS (SELECT 1 FROM ceo_settings c JOIN agents a ON a.id = c.agent_id
                                               WHERE c.org_id = t.org_id AND a.workstation_id = $1))`,
      [workstationId],
    );
    for (const t of threads) await this.drainThread(t.thread_id);
  }

  /** The CEO got a new home: its waiting messages go out there, in order, once it is online (nothing is sent again). */
  async releaseCeoQueue(agentId: string): Promise<void> {
    const threads = await rows(
      this.ctx.pool,
      `SELECT DISTINCT t.thread_id FROM ceo_turns t JOIN ceo_settings c ON c.org_id = t.org_id
        WHERE c.agent_id = $1 AND t.status='queued' AND t.mode='owner'`,
      [agentId],
    );
    for (const t of threads) await this.drainThread(t.thread_id);
  }

  /** The owner's decision on a stale queued message: send it anyway, or drop it. */
  async decideQueued(userId: string, turnId: string, decision: 'send' | 'drop'): Promise<void> {
    const { ctx } = this;
    const turn = await loadTurn(ctx.pool, turnId);
    if (!turn || turn.status !== 'queued' || turn.mode !== 'owner') return;
    if (decision === 'drop') {
      await ctx.store.append([this.turnFinished(turn, 'dropped', 'dropped by the owner')]);
      return;
    }
    if (this.byThread.has(turn.thread_id)) return;
    const msg = turn.message_id
      ? await one(ctx.pool, 'SELECT body, author_user_id FROM thread_messages WHERE id=$1', [turn.message_id])
      : undefined;
    // the message keeps its author's authority: the one who decides "send" does not lend his
    if (msg)
      await this.startCeoTurn(turn.id, (msg.author_user_id as string | null) ?? userId, msg.body as string);
  }

  /** Running CEO turns of a workstation that the runner no longer holds are over (it restarted without them). */
  async reconcileCeoTurns(
    workstationId: string,
    held: string[],
    helloAt: Date,
    opts: { removed?: boolean } = {},
  ): Promise<void> {
    const lost = await rows(
      this.ctx.pool,
      `SELECT * FROM ceo_turns WHERE workstation_id=$1 AND status='running' AND started_at <= $2`,
      [workstationId, helloAt],
    );
    for (const t of lost) {
      if (held.includes(t.id)) continue;
      const c = this.inflight.get(t.id);
      if (c) this.release(c);
      const reason = opts.removed
        ? 'the computer was removed before the reply was ready'
        : 'the Guildwise app restarted before the reply was ready';
      const code = opts.removed ? CHAT_ERROR.ceoComputerRemoved : CHAT_ERROR.workstationOffline;
      // a reconcile always follows a gap: what happened in it was not watched
      const decision =
        t.mode === 'owner' && t.message_id
          ? this.ceoDecision(c ? { ...c, observedAll: false } : undefined, t)
          : undefined;
      const ended = await this.ctx.store
        .append([
          ...(c ? [this.shiftEnded(c, 'lost')] : []),
          this.turnFinished(t, 'failed', reason, decision === 'not_answered' ? { notAnswered: true } : {}),
          ...(await closePendingForTurn(this.ctx.pool, t)),
          ...(decision === 'retry' ? [this.ceoRetryQueued(t, randomUUID(), false)] : []),
          ...(decision === 'not_answered' ? [this.ceoNotAnsweredEvent(t, reason)] : []),
        ])
        .then(() => true)
        .catch((err) => {
          this.ctx.log.error({ err }, 'failed to end lost ceo turn');
          return false;
        });
      const owner = await orgOwnerId(this.ctx.pool, t.org_id);
      // the retry is started by the queue drain that follows the reconcile (`onReconnect`)
      if (ended && decision === 'retry') this.tell(owner, { type: 'chat.retrying', threadId: t.thread_id });
      else if (ended && decision === 'not_answered')
        this.tellNotAnswered(owner, t.thread_id, code, t.message_id);
      else this.fail(owner, t.thread_id, code);
    }
  }

  /**
   * Mentions the server holds as running but no longer has in memory (it restarted while they ran) are over: the answer
   * could not be delivered. A system comment says so and the mention ends as failed; the runner is told to drop the turn.
   */
  async recoverMentions(workstationId: string, helloAt: Date): Promise<void> {
    const lost = await rows(
      this.ctx.pool,
      `SELECT m.*, a.org_id AS agent_org,
              (SELECT s.id FROM shifts s WHERE s.card_id = m.card_id AND s.agent_id = m.agent_id
                  AND s.kind='chat' AND s.status <> 'ended' AND s.started_at >= m.created_at
                ORDER BY s.started_at LIMIT 1) AS shift_id
         FROM card_mentions m JOIN agents a ON a.id = m.agent_id
        WHERE a.workstation_id=$1 AND m.status='running' AND m.created_at <= $2`,
      [workstationId, helloAt],
    );
    const live = new Set(
      [...this.inflight.values()]
        .filter((c) => c.mention)
        .map((c) => (c.mention as { mentionId: string }).mentionId),
    );
    for (const m of lost) {
      if (live.has(m.id)) continue;
      const c: Inflight = {
        chatId: (m.shift_id as string | null) ?? randomUUID(),
        threadId: m.card_id,
        userId: m.requested_by,
        orgId: m.org_id,
        projectId: m.project_id,
        agentId: m.agent_id,
        workstationId,
        startedAt: new Date(m.created_at),
        mention: { mentionId: m.id, cardId: m.card_id, projectId: m.project_id, commentId: m.comment_id },
      };
      if (m.shift_id)
        this.ctx.services.runners.send(
          workstationId,
          'chat.cancel',
          { chatId: c.chatId },
          this.ctx.clock.now(),
        );
      await this.ctx.store
        .append([
          ...(m.shift_id ? [this.shiftEnded(c, 'lost')] : []),
          ...this.mentionFailed(c, 'the server restarted before the agent answered; ask again'),
        ])
        .catch((err) => this.ctx.log.error({ err }, 'failed to end lost mention'));
    }
  }

  /** A reply to this thread is being written right now (the next message would be refused as busy). */
  isBusy(threadId: string): boolean {
    return this.byThread.has(threadId);
  }

  /** The thread an in-flight chat belongs to (the chat id is its shift id): chat-scoped rpcs resolve their intake with it. */
  threadOfChat(chatId: string): string | undefined {
    return this.inflight.get(chatId)?.threadId;
  }

  /** The manager who is talking in an in-flight chat. */
  userOfChat(chatId: string): string | undefined {
    return this.inflight.get(chatId)?.userId;
  }

  cancel(userId: string, threadId: string): void {
    const chatId = this.byThread.get(threadId);
    const c = chatId ? this.inflight.get(chatId) : undefined;
    if (!c || c.userId !== userId) return;
    this.ctx.services.runners.send(
      c.workstationId,
      'chat.cancel',
      { chatId: c.chatId },
      this.ctx.clock.now(),
    );
  }

  onDelta(workstationId: string, msg: RunnerToServerOf<'chat.delta'>): void {
    const c = this.inflight.get(msg.chatId);
    if (c && c.workstationId === workstationId && !c.mention)
      this.tell(c.userId, { type: 'chat.delta', threadId: c.threadId, text: msg.text });
  }

  /** GWP-729: the runner's profile of a CEO owner turn. Counts once and only in time; otherwise the turn stays unknown. */
  async onProfile(workstationId: string, msg: RunnerToServerOf<'chat.profile'>): Promise<void> {
    const c = this.inflight.get(msg.chatId);
    if (!c) return;
    const counts = profileReportCounts({
      ownerTurn: c.workstationId === workstationId && c.ceo?.mode === 'owner',
      reported: c.profile !== undefined,
      toolSeen: c.toolSeen === true,
      acted: c.acted === true,
      observedAll: c.observedAll === true,
    });
    if (!counts) return;
    await this.ctx.store.append([
      {
        streamId: streamId.ceo(c.orgId),
        event: {
          type: 'CeoTurnProfileReported',
          payload: { turnId: c.chatId, orgId: c.orgId, profile: msg.profile },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(c.orgId),
      },
    ]);
    // memory only after the append succeeded: a failed write leaves the turn unknown
    c.profile = msg.profile;
    c.localTools = localToolsOf(msg.profile, c.localTools);
  }

  /** Tool activity of the running turn: forwarded to the browser as it is (not stored; the segments arrive in `chat.done`). */
  onActivity(workstationId: string, msg: RunnerToServerOf<'chat.activity'>): void {
    const c = this.inflight.get(msg.chatId);
    // any tool segment, also a read tool, makes a later profile report too late
    if (c && c.workstationId === workstationId && msg.segment.type === 'tool') c.toolSeen = true;
    // a tool that may change the machine counts as an action (memory only: after a restart the turn is not watched anyway)
    if (c && c.workstationId === workstationId && c.localTools && msg.segment.type === 'tool')
      if (toolChangesState(msg.segment.name)) c.acted = true;
    if (c && c.workstationId === workstationId && !c.mention)
      this.tell(c.userId, {
        type: 'chat.activity',
        threadId: c.threadId,
        seq: msg.seq,
        segment: msg.segment,
        ...(msg.replace ? { replace: true } : {}),
      });
  }

  /** The runner finished one reply. Runs inside the runner-inbox transaction; notify afterwards. */
  async applyDone(
    workstationId: string,
    msg: RunnerToServerOf<'chat.done'>,
    tx: Tx,
  ): Promise<ChatTerminal | undefined> {
    const c = this.inflight.get(msg.chatId) ?? (await this.hydrate(msg.chatId, workstationId));
    if (!c || c.workstationId !== workstationId) return undefined;
    if (c.ceo) return this.applyCeoDone(c, msg, tx);
    if (c.mention) return this.applyMentionDone(c, msg, tx);
    const messageId = randomUUID();
    await this.ctx.store.append(
      [
        {
          streamId: streamId.thread(c.threadId),
          event: {
            type: 'ThreadMessagePosted',
            payload: {
              threadId: c.threadId,
              messageId,
              authorKind: 'agent',
              authorAgentId: c.agentId,
              kind: 'chat',
              body: turnBody(msg),
              data: {
                ...(msg.runtimeSessionId ? { runtimeSessionId: msg.runtimeSessionId } : {}),
                usage: msg.usage,
                ...segmentData(msg),
              },
            },
          },
          actor: agentActor(c.agentId),
          scope: c.projectId ? projectScope(c.orgId, c.projectId) : orgScope(c.orgId),
        },
        this.shiftEnded(c, 'reported', msg.usage),
      ],
      { tx },
    );
    this.release(c);
    const message = await threadMessageById(tx, messageId);
    return { userId: c.userId, threadId: c.threadId, messageId, ...(message ? { message } : {}) };
  }

  async applyError(
    workstationId: string,
    msg: RunnerToServerOf<'chat.error'>,
    tx: Tx,
  ): Promise<ChatTerminal | undefined> {
    const c = this.inflight.get(msg.chatId) ?? (await this.hydrate(msg.chatId, workstationId));
    if (!c || c.workstationId !== workstationId) return undefined;
    if (c.ceo) return this.applyCeoError(c, msg, tx);
    if (c.mention) {
      await this.ctx.store.append(
        [
          this.shiftEnded(c, msg.error === 'cancelled' ? 'stopped' : 'crashed'),
          ...this.mentionFailed(c, msg.error),
        ],
        { tx },
      );
      this.release(c);
      return { silent: true, userId: c.userId, threadId: c.threadId, reason: msg.error };
    }
    const decision = msg.error !== 'cancelled' ? this.directDecision(c) : undefined;
    await this.ctx.store.append(
      [
        this.shiftEnded(c, msg.error === 'cancelled' ? 'stopped' : 'crashed'),
        ...(decision === 'not_answered' && c.messageId ? [this.directNotAnsweredEvent(c, msg.error)] : []),
      ],
      { tx },
    );
    this.release(c);
    const base = { userId: c.userId, threadId: c.threadId, reason: msg.error };
    if (decision === 'retry' && c.messageId && c.body !== undefined)
      return {
        ...base,
        retrying: true,
        directRetry: {
          userId: c.userId,
          threadId: c.threadId,
          messageId: c.messageId,
          body: c.body,
          retryOf: c.chatId,
        },
      };
    if (decision === 'not_answered' && c.messageId)
      return { ...base, notAnswered: { messageId: c.messageId } };
    return base;
  }

  /** What to do with the owner's direct chat turn that ended without an answer. */
  private directDecision(c: Inflight): 'retry' | 'not_answered' | undefined {
    if (c.ceo || c.mention || !c.messageId) return undefined;
    return cutOffDecision({
      ownerTurn: true,
      isRetry: !!c.retryOf,
      acted: c.acted === true,
      localTools: c.localTools ?? true,
      observedAll: c.observedAll === true,
    });
  }

  private directNotAnsweredEvent(c: Inflight, reason: string): AppendInput {
    return this.notAnsweredEvent({
      threadId: c.threadId,
      orgId: c.orgId,
      projectId: c.projectId,
      messageId: c.messageId as string,
      reason,
    });
  }

  /** The one retry of a direct chat turn: the same stored message, when the thread is free and the agent may still answer. */
  private async startDirectRetry(
    p: Omit<PendingDirectRetry, 'deadline'> | NonNullable<ChatTerminal['directRetry']>,
  ) {
    const giveUp = async (reason: string, row?: Row) => {
      const orgId = 'orgId' in p ? p.orgId : row?.org_id;
      if (!orgId) return this.fail(p.userId, p.threadId, reason);
      await this.ctx.store.append([
        this.notAnsweredEvent({
          threadId: p.threadId,
          orgId,
          projectId: 'projectId' in p ? p.projectId : (row?.thread_project_id ?? null),
          messageId: p.messageId,
          reason,
        }),
      ]);
      this.tellNotAnswered(p.userId, p.threadId, reason, p.messageId);
    };
    const loaded = await this.loadChatThread(p.userId, p.threadId);
    if ('reason' in loaded) return giveUp(loaded.reason);
    if (this.byThread.has(p.threadId)) return giveUp(CHAT_ERROR.busy, loaded.row);
    const pre = await this.directPreflight(loaded.row);
    if ('reason' in pre) return giveUp(pre.reason, loaded.row);
    await this.beginDirect(loaded.row, pre.account, p.userId, p.threadId, p.body, {
      messageId: p.messageId,
      retryOf: p.retryOf,
    });
  }

  /** Direct chats whose workstation did not come back in time for their retry: not answered. Called by the reaper. */
  async expireRetries(): Promise<void> {
    const now = this.ctx.clock.now().getTime();
    for (const [chatId, p] of [...this.pendingDirect]) {
      if (p.deadline > now) continue;
      this.pendingDirect.delete(chatId);
      await this.ctx.store.append([
        this.notAnsweredEvent({
          threadId: p.threadId,
          orgId: p.orgId,
          projectId: p.projectId,
          messageId: p.messageId,
          reason: CHAT_ERROR.workstationOffline,
        }),
      ]);
      this.tellNotAnswered(p.userId, p.threadId, CHAT_ERROR.workstationOffline, p.messageId);
    }
  }

  /**
   * A request of a running shift, before it runs: a chat turn that changes something is marked (it is then never retried
   * automatically). The mark of a CEO turn is durable and written first; if it cannot be written, this throws and the
   * request fails.
   */
  async noteRpc(shiftId: string, method: string, params: unknown): Promise<void> {
    const c = this.inflight.get(shiftId);
    // any request, also a read, makes a later profile report too late
    if (c) c.toolSeen = true;
    if (!rpcChangesState(method, params)) return;
    if (c?.acted) return;
    if (c && !c.ceo) {
      c.acted = true;
      return;
    }
    const t = c
      ? { id: c.chatId, org_id: c.orgId, acted_at: null }
      : await one(
          this.ctx.pool,
          `SELECT id, org_id, acted_at FROM ceo_turns WHERE id=$1 AND status='running'`,
          [shiftId],
        );
    if (!t || t.acted_at) {
      if (c) c.acted = true;
      return;
    }
    await this.ctx.store.append([
      {
        streamId: streamId.ceo(t.org_id),
        event: {
          type: 'CeoTurnActed',
          payload: { turnId: t.id, orgId: t.org_id, via: 'rpc', method: method.slice(0, 80) },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(t.org_id),
      },
    ]);
    if (c) c.acted = true;
  }

  notify(t: ChatTerminal | undefined): void {
    if (!t || t.silent) return;
    if (t.messageId)
      this.tell(t.userId, {
        type: 'chat.done',
        threadId: t.threadId,
        messageId: t.messageId,
        ...(t.message ? { message: t.message } : {}),
      });
    else if (t.retrying) this.tell(t.userId, { type: 'chat.retrying', threadId: t.threadId });
    else if (t.notAnswered)
      this.tellNotAnswered(t.userId, t.threadId, t.reason ?? CHAT_ERROR.runnerError, t.notAnswered.messageId);
    else this.fail(t.userId, t.threadId, t.reason ?? CHAT_ERROR.runnerError);
    if (t.directRetry)
      void this.startDirectRetry(t.directRetry).catch((err) =>
        this.ctx.log.error({ err }, 'direct chat retry failed'),
      );
    // The reply is out: the next queued message of a CEO conversation may start.
    if (t.ceoThread)
      void this.drainThread(t.ceoThread).catch((err) =>
        this.ctx.log.error({ err }, 'ceo queue drain failed'),
      );
  }

  /** The runner's socket closed: its chats cannot finish (the runner kills them too). */
  async workstationLost(workstationId: string): Promise<void> {
    for (const c of [...this.inflight.values()]) {
      if (c.workstationId !== workstationId) continue;
      // The server misses what the turn does while the connection is down.
      c.observedAll = false;
      // A CEO owner or order turn survives a dropped connection: the runner keeps it going and delivers the reply on
      // reconnect (`reconcileCeoTurns` fails the turns the runner no longer holds).
      if (c.ceo) continue;
      await this.directLost(c).catch((err) => this.ctx.log.error({ err }, 'failed to end lost chat'));
    }
  }

  /** A direct chat cut off by a lost workstation: it waits for the workstation for its one retry, or is not answered. */
  private async directLost(c: Inflight): Promise<void> {
    const decision = this.directDecision(c);
    if (!decision) return this.finish(c, 'lost', CHAT_ERROR.workstationOffline);
    this.release(c);
    const messageId = c.messageId as string;
    await this.ctx.store.append([
      this.shiftEnded(c, 'lost'),
      ...(decision === 'not_answered' ? [this.directNotAnsweredEvent(c, CHAT_ERROR.workstationOffline)] : []),
    ]);
    if (decision === 'not_answered')
      return this.tellNotAnswered(c.userId, c.threadId, CHAT_ERROR.workstationOffline, messageId);
    this.pendingDirect.set(c.chatId, {
      userId: c.userId,
      threadId: c.threadId,
      orgId: c.orgId,
      projectId: c.projectId,
      workstationId: c.workstationId,
      messageId,
      body: c.body ?? '',
      retryOf: c.chatId,
      deadline: this.ctx.clock.now().getTime() + DIRECT_RETRY_WAIT_MS,
    });
    this.tell(c.userId, { type: 'chat.retrying', threadId: c.threadId });
  }

  private async finish(c: Inflight, outcome: 'rejected' | 'crashed' | 'lost', reason: string): Promise<void> {
    this.release(c);
    await this.ctx.store.append([
      this.shiftEnded(c, outcome),
      ...(c.mention ? this.mentionFailed(c, reason) : []),
    ]);
    if (!c.mention) this.fail(c.userId, c.threadId, reason);
  }

  // ------------------------------------------------------------------------------------ @agent in a card comment (S-B2)

  /**
   * Starts one mention as a small read-only chat turn of the agent about the card. Cost is booked as a chat shift on the card
   * (so the card's spend, the project budget and the provider cap include it); the answer is posted in the card thread when it
   * is done. The checks that a chat makes at its start apply here too: workstation online, project not paused or over budget,
   * provider cap, one run per card at a time. Returns the reason when it did not start; nothing is recorded then.
   */
  async startMention(a: {
    userId: string;
    card: Row;
    agent: Row;
    commentId: string;
    mentionId: string;
    prompt: string;
    /** The tools the commenter may grant and the role allows (edit, shell); absent: read only. */
    work?: { tools: string[] };
  }): Promise<{ ok: true; chatId: string } | { ok: false; reason: string }> {
    const { ctx } = this;
    const { card, agent } = a;
    // A person's chat on the card thread is a single reply at a time; mentions run side by side, up to the per-comment cap.
    if (this.byThread.has(card.id))
      return { ok: false, reason: 'an agent is already answering on this card' };
    // Check and take the slot in one synchronous step (no await in between), so concurrent mentions cannot all pass.
    const slot = { commentId: a.commentId, cardId: card.id, ...(a.work ? { work: true } : {}) };
    if (a.work && this.workingCards.has(card.id))
      return { ok: false, reason: 'another agent is already working on this card from a comment' };
    if (
      (this.mentionsByComment.get(slot.commentId) ?? 0) >= MENTION_LIMITS.perComment ||
      (this.mentionsByCard.get(slot.cardId) ?? 0) >= MENTION_LIMITS.perComment
    )
      return { ok: false, reason: 'agents are already answering on this card; try again in a moment' };
    this.mentionsByComment.set(slot.commentId, (this.mentionsByComment.get(slot.commentId) ?? 0) + 1);
    this.mentionsByCard.set(slot.cardId, (this.mentionsByCard.get(slot.cardId) ?? 0) + 1);
    if (a.work) this.workingCards.add(card.id);
    const state = { registered: false };
    try {
      const refusal = await this.mentionPreflight(card, agent);
      if (refusal) return { ok: false, reason: refusal };
      return await this.runMention(a, state);
    } finally {
      // Once the turn is in `inflight`, `release` gives the slot back; before that, it is given back here.
      if (!state.registered) this.releaseMentionSlot(slot);
    }
  }

  /**
   * The account a chat about a project's card runs on: the one the project chose for the agent's runtime (owner decision
   * 2026-10-25; it used to be main). `{ key: null }` is the main account; null means the chat cannot start now (the account is out
   * with no fallback, is not set up on the workstation, may not be used there, or the runner is too old to run a chat on it).
   * Chats that are not about a card keep the main account.
   */
  private async chatAccount(
    agent: Row,
    projectId: string | null | undefined,
    cardId: string | null | undefined,
  ): Promise<{ key: string | null } | null> {
    const { ctx } = this;
    if (!projectId || !cardId || !agent.workstation_id) return { key: null };
    const accounts = await loadProjectAccounts(ctx.pool, [projectId]);
    const ws = await one(
      ctx.pool,
      `SELECT w.user_id AS ws_user_id, w.share_accounts, w.runtimes, w.model_override, c.capabilities
         FROM workstations w LEFT JOIN workstation_capabilities c ON c.workstation_id = w.id WHERE w.id=$1`,
      [agent.workstation_id],
    );
    if (!ws) return { key: null };
    const hit = accountForAgent(
      accounts,
      projectId,
      effectiveAgentRow({
        runtime: agent.runtime as string,
        model: agent.model as string,
        runtimes: ws.runtimes,
        org_id: agent.org_id,
        ws_user_id: ws.ws_user_id,
        share_accounts: ws.share_accounts,
        ws_model_override: ws.model_override,
      }),
      ctx.clock.now(),
    );
    if (!hit) return null;
    if (hit.key === 'main') return { key: null };
    // a runner that does not know `chat.start.account` would answer on its main account
    if (!((ws.capabilities as string[] | null) ?? []).includes(CHAT_ACCOUNTS_CAPABILITY)) return null;
    return { key: hit.key };
  }

  /** The checks a chat makes at its start; the reason, or undefined when the mention may start. */
  private async mentionPreflight(card: Row, agent: Row): Promise<string | undefined> {
    const { ctx } = this;
    if (await isProjectPaused(ctx.pool, card.project_id)) return CHAT_ERROR.projectPaused;
    const held = await one(
      ctx.pool,
      `SELECT ${budgetPausedSql('p', '$2')} AS held FROM projects p WHERE p.id=$1`,
      [card.project_id, ctx.clock.now()],
    );
    if (held?.held === true) return 'the project has used its monthly budget';
    if (
      agent.status !== 'active' ||
      !agent.workstation_id ||
      !ctx.services.runners.isOnline(agent.workstation_id)
    )
      return CHAT_ERROR.workstationOffline;
    if (!(await workstationServesOrg(ctx.pool, agent.workstation_id, agent.org_id)))
      return CHAT_ERROR.simulationWorkstation;
    if (
      await agentCapBlocked(
        ctx.pool,
        { ...agent, runtimes: await runtimeReports(ctx.pool, agent.workstation_id) } as never,
        ctx.clock.now(),
      )
    )
      return CHAT_ERROR.providerCapReached;
    if (!(await this.chatAccount(agent, card.project_id, card.id))) return CHAT_ERROR.accountUnavailable;
    return undefined;
  }

  private async runMention(
    a: {
      userId: string;
      card: Row;
      agent: Row;
      commentId: string;
      mentionId: string;
      prompt: string;
      work?: { tools: string[] };
    },
    state: { registered: boolean },
  ): Promise<{ ok: true; chatId: string } | { ok: false; reason: string }> {
    const { ctx } = this;
    const { card, agent } = a;
    const project = await one(ctx.pool, 'SELECT key FROM projects WHERE id=$1', [card.project_id]);
    const row: Row = {
      ...agent,
      thread_kind: 'card',
      thread_project_id: card.project_id,
      thread_card_id: card.id,
      project_key: project?.key,
      card_ref: card.ref,
      card_worktree_path: card.worktree_path,
      card_external_ref: card.fields?.externalRef,
    };
    const account = await this.chatAccount(agent, card.project_id, card.id);
    if (!account) return { ok: false, reason: CHAT_ERROR.accountUnavailable };
    const chatId = randomUUID();
    const c: Inflight = {
      chatId,
      threadId: card.id,
      userId: a.userId,
      orgId: agent.org_id,
      projectId: card.project_id,
      agentId: agent.id,
      workstationId: agent.workstation_id,
      startedAt: ctx.clock.now(),
      mention: {
        mentionId: a.mentionId,
        cardId: card.id,
        projectId: card.project_id,
        commentId: a.commentId,
        ...(a.work ? { work: true } : {}),
      },
    };
    this.inflight.set(chatId, c);
    state.registered = true;
    try {
      await ctx.store.append([
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardMentionRequested',
            payload: {
              mentionId: a.mentionId,
              orgId: agent.org_id,
              projectId: card.project_id,
              cardId: card.id,
              agentId: agent.id,
              requestedBy: a.userId,
              commentId: a.commentId,
              ...(a.work ? { work: true } : {}),
            },
          },
          actor: userActor(a.userId),
          scope: projectScope(agent.org_id, card.project_id),
        },
        {
          streamId: streamId.shift(chatId),
          event: {
            type: 'ShiftStarted',
            payload: {
              shiftId: chatId,
              agentId: agent.id,
              workstationId: agent.workstation_id,
              cardId: card.id,
              kind: 'chat',
              runtime: agent.runtime,
              model: agent.model,
              overflow: false,
              chatUserId: a.userId,
              projectId: card.project_id,
              ...(account.key ? { accountKey: account.key } : {}),
            },
          },
          actor: runnerActor(agent.workstation_id),
          scope: orgScope(agent.org_id),
        },
      ]);
      const sent = await this.sendChatStart(row, c, a.prompt, {
        userId: a.userId,
        ...(account.key ? { account: account.key } : {}),
      });
      if (!sent) {
        await this.finish(c, 'rejected', CHAT_ERROR.workstationOffline);
        return { ok: false, reason: CHAT_ERROR.workstationOffline };
      }
      return { ok: true, chatId };
    } catch (err) {
      ctx.log.error({ err }, 'mention start failed');
      await this.finish(c, 'crashed', CHAT_ERROR.runnerError).catch(() => {});
      return { ok: false, reason: CHAT_ERROR.runnerError };
    }
  }

  /** The agent's answer, posted as a reply comment in the card thread, with the end of the mention. */
  private async applyMentionDone(
    c: Inflight,
    msg: RunnerToServerOf<'chat.done'>,
    tx: Tx,
  ): Promise<ChatTerminal> {
    const m = c.mention as NonNullable<Inflight['mention']>;
    const scope = projectScope(c.orgId, m.projectId);
    await this.ctx.store.append(
      [
        {
          streamId: streamId.thread(c.threadId),
          event: {
            type: 'ThreadMessagePosted',
            payload: {
              threadId: c.threadId,
              messageId: randomUUID(),
              cardId: m.cardId,
              authorKind: 'agent',
              authorAgentId: c.agentId,
              kind: 'comment',
              body: turnBody(msg).slice(0, 20000) || '(no answer)',
              data: { replyTo: m.commentId, mentionId: m.mentionId, usage: msg.usage, ...segmentData(msg) },
            },
          },
          actor: agentActor(c.agentId),
          scope,
        },
        {
          streamId: streamId.card(m.cardId),
          event: {
            type: 'CardMentionEnded',
            payload: { mentionId: m.mentionId, cardId: m.cardId, outcome: 'replied' },
          },
          actor: agentActor(c.agentId),
          scope,
        },
        this.shiftEnded(c, 'reported', msg.usage),
      ],
      { tx },
    );
    this.release(c);
    return { silent: true, userId: c.userId, threadId: c.threadId };
  }

  /** A mention that could not finish: a system comment says so, and the mention ends as failed. */
  private mentionFailed(c: Inflight, reason: string): AppendInput[] {
    const m = c.mention as NonNullable<Inflight['mention']>;
    const scope = projectScope(c.orgId, m.projectId);
    return [
      {
        streamId: streamId.thread(c.threadId),
        event: {
          type: 'ThreadMessagePosted',
          payload: {
            threadId: c.threadId,
            messageId: randomUUID(),
            cardId: m.cardId,
            authorKind: 'system',
            kind: 'system',
            body: `The agent could not answer the mention: ${reason.slice(0, 300)}`,
            data: { replyTo: m.commentId, mentionId: m.mentionId },
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
      {
        streamId: streamId.card(m.cardId),
        event: {
          type: 'CardMentionEnded',
          payload: {
            mentionId: m.mentionId,
            cardId: m.cardId,
            outcome: 'failed',
            reason: reason.slice(0, 500),
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      },
    ];
  }

  private shiftEnded(
    c: Inflight,
    outcome: 'reported' | 'stopped' | 'crashed' | 'rejected' | 'lost',
    usage = ZERO_USAGE,
  ): AppendInput {
    return {
      streamId: streamId.shift(c.chatId),
      event: {
        type: 'ShiftEnded',
        payload: {
          shiftId: c.chatId,
          agentId: c.agentId,
          outcome,
          durationMs: Math.max(0, this.ctx.clock.now().getTime() - c.startedAt.getTime()),
          usage,
          guardViolations: [],
        },
      },
      actor: runnerActor(c.workstationId),
      scope: orgScope(c.orgId),
    };
  }
}
