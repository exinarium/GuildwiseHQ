import { z } from 'zod';
import { BacklogPriority, BacklogSort, BacklogStatus } from '../backlog/index.ts';
import { TOPIC_AREAS, TOPIC_AUDIENCES } from '../blog/topic.ts';
import { GapFinishSchema } from '../cards/requirement-checklist.ts';
import { DOCUMENT_MAX_TAGS } from '../documents/index.ts';
import { DELEGATION_ROUTES } from './delegation.ts';
import { DIAGNOSTICS_DEFAULT_LINES, DIAGNOSTICS_MAX_LINES } from './diagnostics.ts';
import type { OwnerWordChoice } from './owner-word.ts';

/**
 * `aom ceo ...` over the runner IPC (docs/design/ceo-agent-v2.md section 4): one rpc method `ceo` with an `op`. The runner
 * forwards it unchanged to the server, which accepts it only from a shift or chat of the organization's CEO.
 */

export const CEO_ACTIONS = [
  'answer',
  'triage',
  'resolve-notice',
  'release',
  'release-backoff',
  'reassign',
  /** `aom ceo act move`: move a card to another stage of its workflow (the same command the owner's Move button runs). */
  'move',
  /** `aom ceo act raise-model`: run this card's next shifts on a stronger model and/or effort (a per-card override). */
  'raise-model',
  /** `aom ceo act send-to-tester`: cancel the open bug card(s) of a failed test and send the card back to the tester with a note. */
  'send-to-tester',
  'priority',
  'cancel-card',
  'stop-shift',
  'kill-tools',
  'pause-agent',
  'resume-agent',
  'model',
  'seniority',
  'allow',
  /** `aom ceo act move-workstation`: move an agent to another workstation of the Owner (the owner/admin move). */
  'move-workstation',
  /** `aom ceo act move-agents-off`: move every movable agent off an offline or removed workstation (the owner's bulk move). */
  'move-agents-off',
  /** `aom ceo act size-exception`: ask the owner, with a reason, to let an over-budget pull request stay as one. */
  'size-exception',
  'hire',
  /** `aom ceo act hire-crew`: hire a whole preset crew (solo, product, full) in one step. */
  'hire-crew',
  'bench',
  'retire',
  'scale',
  'apply-rec',
  'devops',
  'propose-order',
  'activate-order',
  'retire-entry',
  'message',
  'intake',
  'specify',
  'draft-cards',
  /** `aom ceo act depend-add|depend-change|depend-remove`: set, change or remove the order between two cards (A waits for B). */
  'depend-add',
  'depend-change',
  'depend-remove',
  /** The project backlog (`aom ceo backlog add|update|send`): wanted work outside development. */
  'backlog-add',
  'backlog-update',
  'backlog-send',
  /** `aom deploy run <env>`: ask the server for a release through the project's approved delivery recipe. */
  'deploy',
  /** `aom ceo order invoke`: the wake's CEO asks the server for a full-power turn that enforces one authorized order. */
  'invoke-order',
  /** `aom ceo act file-doc --file <path> ...`: file a document in a project's Documents (awaiting approval). */
  'file-doc',
  /** `aom ceo act approve-doc --doc <id> --verdict approve|reject --why "..."`: approve or reject (or, under recommend, recommend) a filed document. */
  'approve-doc',
  /** `aom ceo act approve-step --card <REF> --decision approve|send_back|escalate --note "..."`: decide an approval step the owner handed to Ada (escalate: a design, to the owner; refused at hands-off). */
  'approve-step',
  /** `aom ceo act approve-devops --item <id> --decision approve|reject --note "..."`: decide a non-destructive DevOps approval the owner handed to Ada. */
  'approve-devops',
  /** `aom ceo act approve-recipe --project <KEY> --hash <sha256> --decision approve|reject --note "..."`: decide a delivery recipe change the owner handed to Ada (never production, who may release, gates or secrets). */
  'approve-recipe',
  /** `aom ceo act release-test --item <id> --note "..."`: release a waiting deploy to a test environment the owner handed to Ada (never production). */
  'release-test',
  /** `aom ceo act approve-definition --item <id> --decision approve|reject --note "..."`: decide a new role the owner handed to Ada (never a workflow or a wide role). */
  'approve-definition',
  /** `aom ceo act finish-with-gap --item <id> --decision finish|keep_open --gaps '<json>' --note "..."`: decide a held requirement gap (only a real device or a check that runs elsewhere; a security or never-ran item needs a check run first). */
  'finish-with-gap',
  /** `aom ceo act ci-fix-card`: file the one fix card of a failing CI streak on the working branch. */
  'ci-fix-card',
  /** `aom ceo act pin-bump`: ask for a deploy repository's submodule pin to move to the latest merge. */
  'pin-bump',
  /** `aom ceo act devops-close --request <id> --outcome fixed|not_fixed|superseded|not_needed --note "..."`: close a DevOps request you filed, with its outcome on the card. */
  'devops-close',
  /** `aom ceo act repair --request <id> --action <name> [--params '<json>']`: run a repair yourself, only when DevOps is stuck, offline or the problem (the server measures it). */
  'repair',
  /** `aom ceo act consult --agent <name|id> [--agent ...] --question "<text>" [--quote "<outside text>"] [--project KEY] [--card REF] [--branch NAME] [--rounds N] [--minutes N] [--group]`: ask agents a read-only question without a card (advice only); `--group` makes it one shared conversation of 2 to 5 agents with one outcome. */
  'consult',
  /** `aom ceo act consult-reply --id <consultation id> (--text "<reply>" | --end "<why>")`: answer a colleague's clarifying question, or end the consultation. */
  'consult-reply',
  /** `aom ceo act consult-close --id <consultation id> --outcome answer|decision|no_answer --text "..."`: close a group consultation you opened with one outcome. */
  'consult-close',
  /** `aom ceo act consult-approve --id <consultation id>`: let a group an agent asked for start (it grants no right, budget or permission). */
  'consult-approve',
  /** `aom ceo act consult-refuse --id <consultation id> --reason "<why>"`: refuse a group an agent asked for; the asker gets the reason. */
  'consult-refuse',
] as const;
export const CeoActionName = z.enum(CEO_ACTIONS);
export type CeoActionName = z.infer<typeof CeoActionName>;

const Reasoned = {
  reason: z.string().trim().min(3).max(2000),
  confidence: z.number().min(0).max(1),
  /** Ids the decision rests on: `ledger:<id>`, `memory:<id>`, `signal:<id>`, `hr:<id>`, `desk:<id>`. */
  evidence: z.array(z.string().min(1).max(100)).max(20).default([]),
};

export const CeoActRpc = z.object({
  op: z.literal('act'),
  action: CeoActionName,
  params: z.record(z.string(), z.unknown()).default({}),
  ...Reasoned,
  key: z.string().min(1).max(200).optional(),
  dryRun: z.boolean().default(false),
});

export const CeoRpcSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('snapshot'), section: z.string().max(40).optional() }),
  z.object({
    op: z.literal('show'),
    kind: z.enum([
      'card',
      'agent',
      'project',
      'shift',
      'desk-item',
      'workstation',
      'document',
      'decision',
      'ci',
    ]),
    ref: z.string().min(1).max(200),
  }),
  z.object({
    op: z.literal('search'),
    in: z.enum(['desk', 'cards', 'memory']),
    q: z.string().min(1).max(300),
  }),
  z.object({ op: z.literal('costs'), days: z.number().int().min(1).max(90).default(30) }),
  /**
   * `aom ceo diag server|workstation ...`: diagnostics for the owner's full-power turn (docs/investigations/ceo-full-power.md).
   * Read-only and masked. `server` is this Guildwise server (status, or its recent log lines); `workstation` asks one of the
   * Owner's runners (0.1.65+) for its logs or status over its connection.
   */
  z.object({
    op: z.literal('diag'),
    target: z.enum(['server', 'workstation']),
    /** server: `status` or `logs`; workstation: a `RunnerLogKind` (the server checks it against the target). */
    kind: z.string().trim().max(20).default(''),
    lines: z.number().int().min(1).max(DIAGNOSTICS_MAX_LINES).default(DIAGNOSTICS_DEFAULT_LINES),
    grep: z.string().trim().min(1).max(200).optional(),
    /** server `logs`: the lowest level to show (`warn` shows warn, error and fatal). */
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** workstation: its name or id. */
    ref: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().max(200).optional(),
    since: z.string().trim().max(40).optional(),
    /** workstation: the request started by an earlier call; the answer is collected with it (the runner's answer takes seconds). */
    requestId: z.uuid().optional(),
  }),
  /**
   * Which projects, repositories and areas a request belongs to (`aom ceo route "<request>"`, docs/design/project-graphs.md
   * section 8). Read-only. The workstation answers it from the organization graph in the organization vault; the server
   * only knows the verb.
   */
  z
    .object({
      op: z.literal('route'),
      q: z.string().trim().max(500).default(''),
      /** The links the code suggests (drafts) instead of a ranking: for the CEO to show the owner in chat. */
      drafts: z.boolean().default(false),
    })
    .refine((r) => r.drafts || r.q.length > 0, {
      message: 'give a request to route, or --drafts',
      path: ['q'],
    }),
  CeoActRpc,
  z.object({
    op: z.literal('recommend'),
    item: z.uuid().optional(),
    option: z.string().max(40).optional(),
    text: z.string().max(4000).optional(),
    action: CeoActionName.optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    urgent: z.boolean().default(false),
    ...Reasoned,
    key: z.string().min(1).max(200).optional(),
  }),
  z.object({
    op: z.literal('notify'),
    kind: z.enum(['needs_you', 'urgent', 'task_done']),
    text: z.string().trim().min(1).max(4000),
    title: z.string().trim().min(1).max(200).optional(),
    task: z.uuid().optional(),
    item: z.uuid().optional(),
    /** p3 (card 3): the DevOps request the notice is about; the notice closes when a pending request ends. */
    request: z.uuid().optional(),
    key: z.string().min(1).max(200).optional(),
  }),
  z.object({
    op: z.literal('task'),
    sub: z.enum(['create', 'update', 'list']),
    id: z.uuid().optional(),
    title: z.string().trim().min(1).max(300).optional(),
    request: z.string().max(4000).optional(),
    status: z
      .enum(['open', 'in_progress', 'waiting_owner', 'waiting_work', 'done', 'failed', 'cancelled'])
      .optional(),
    note: z.string().max(4000).optional(),
    due: z.iso.datetime().optional(),
    watch: z
      .array(
        z.object({
          kind: z.enum(['card', 'devops', 'desk', 'agent', 'consultation']),
          id: z.string().min(1),
        }),
      )
      .optional(),
  }),
  /**
   * `aom ceo delegate`: Ada picks who does an owner's request. The server opens (or continues) the task, runs the route's
   * action through the policy, follows its target and posts the one-line route and result. Not `route`: that op is the
   * organization graph's project routing.
   */
  z.object({
    op: z.literal('delegate'),
    /** An open task; absent: a new task (owner turn only), titled `title`, with the owner's words in `request`. */
    task: z.uuid().optional(),
    title: z.string().trim().min(1).max(300).optional(),
    request: z.string().max(4000).optional(),
    route: z.enum(DELEGATION_ROUTES),
    who: z.string().trim().max(120).optional(),
    /** The one line the owner reads: why this route. */
    why: z.string().trim().min(3).max(200),
    /**
     * Route params: devops = the `devops` action's params; consult = the `consult` action's params (agent, question, ...);
     * card = the `intake` action's params; repair {action, params}; owner {matter, key?, question}; self {result}.
     */
    params: z.record(z.string(), z.unknown()).default({}),
    ...Reasoned,
    dryRun: z.boolean().default(false),
  }),
  /**
   * `aom ceo owner-word`: carry out a Desk decision on the owner's word. The server checks that `message` is the owner's
   * own message this turn answers, that `words` are in the owner's own text, that the item was listed in this
   * conversation and that the words say the choice; passkey-only items are refused.
   */
  z.object({
    op: z.literal('owner_word'),
    message: z.uuid().optional(),
    item: z.uuid(),
    choice: z
      .string()
      .regex(/^(approve|reject|dismiss|acknowledge|answer|option:.{1,100})$/)
      .transform((s) => s as OwnerWordChoice),
    words: z.string().max(500),
    /** The answer to file for a question ('answer'); the owner's words are kept next to it. */
    text: z.string().max(20000).optional(),
    note: z.string().max(2000).optional(),
  }),
  /** `aom ceo desk present`: list Desk items for the owner in this conversation (numbered, with their choices). */
  z.object({ op: z.literal('desk_present'), items: z.array(z.uuid()).min(1).max(20) }),
  /**
   * `aom ceo desk waiting|decide|clarify|leave`: the owner's Desk in their own chat turn. `waiting` lists what needs the
   * owner (most urgent first); `decide` carries out the owner's answer for one item on the owner's word; `clarify` asks
   * once; `leave` keeps an item waiting and says why.
   */
  z.object({
    op: z.literal('desk_chat'),
    sub: z.enum(['waiting', 'decide', 'clarify', 'leave']),
    /** waiting: up to 20 items instead of 10 ("show more"). */
    more: z.boolean().optional(),
    /** decide|leave: one item ('#n' in the latest list, a card ref or an item id); clarify: 1-4 items. */
    items: z.array(z.string().trim().min(1).max(60)).min(1).max(4).optional(),
    /** decide: a choice id or label of the item, or 'yes' / 'no'. */
    choice: z.string().trim().min(1).max(80).optional(),
    /** decide: the owner's instruction kept with the choice (e.g. the send-back reason). */
    note: z.string().trim().max(2000).optional(),
    /** decide: the owner's own words for this item only, with its number or ref. */
    words: z.string().trim().min(1).max(500).optional(),
    /** clarify: the question and 2-4 concrete options. */
    question: z.string().trim().min(3).max(500).optional(),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(4).optional(),
    /** leave: why it stays waiting. */
    why: z.enum(['unclear', 'owner_waits', 'needs_passkey', 'desk_only']).optional(),
  }),
  /** The CEO's turn in the discussion after the owner corrected one of its decisions (`aom ceo review-reply`). */
  z.object({
    op: z.literal('review_reply'),
    item: z.uuid(),
    stance: z.enum(['agree', 'disagree']),
    /** What it got wrong and why. */
    reflection: z.string().trim().min(3).max(2000),
    /** The rule for next time, in the CEO's own words. */
    lesson: z.string().trim().min(3).max(1000),
    /** Comments on the BA's proposed fix cards. */
    cardChanges: z.string().trim().max(2000).optional(),
  }),
  z.object({
    op: z.literal('memory'),
    sub: z.enum(['propose', 'confirm']),
    id: z.uuid().optional(),
    text: z.string().trim().min(1).max(1000).optional(),
    kind: z.enum(['rule', 'preference', 'decision_pattern', 'fact']).default('rule'),
    /** `owner_chat` (the owner said it in the CEO chat) or `desk:<itemId>` (the owner's own answer). */
    source: z.string().min(1).max(100).optional(),
    quote: z.string().max(1000).optional(),
    scope: z.string().max(100).default('org'),
  }),
  /**
   * `aom ceo correction record`: the owner said "you did X, I'd rather Y" in the chat (owner turns only; the server attaches the
   * source message). Writes the active `correction` memory at once; `remedy: 'undo'` takes the action back. `decision` names a
   * decision memory with no action (a triage park or next batch): its undo keeps the item open as the owner's.
   */
  z.object({
    op: z.literal('correction'),
    action: z.uuid().optional(),
    decision: z.uuid().optional(),
    text: z.string().trim().min(3).max(4000),
    rule: z.string().trim().min(3).max(1000),
    remedy: z.enum(['none', 'undo']).default('none'),
  }),
  /** The off-system job log (`aom ceo job start|log|repeats`). */
  z.object({
    op: z.literal('job'),
    sub: z.enum(['start', 'log', 'repeats']),
    kind: z.string().trim().min(1).max(60).optional(),
    why: z.string().max(1000).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().max(2000).optional(),
    project: z.string().max(10).optional(),
    /** `log`: the main command the job was done with (its first word feeds the repeat rule: same command twice = automation). */
    command: z.string().max(200).optional(),
  }),
  /**
   * Research topics for the Guildwise blog (`aom ceo topic propose|list`, docs/design/ceo-blog-topics.md). `propose` gives
   * one generic question for problem notes (`from`: note ids), or for something the owner just said ("make that a blog
   * topic": no `from`). The server scrubs it; the owner reviews it.
   */
  z.object({
    op: z.literal('topic'),
    sub: z.enum(['propose', 'list']),
    question: z.string().trim().max(400).optional(),
    area: z.enum(TOPIC_AREAS).optional(),
    audience: z.enum(TOPIC_AUDIENCES).optional(),
    from: z.array(z.string().trim().min(8).max(40)).max(20).default([]),
  }),
  /** The project backlog list (`aom ceo backlog list`), read-only; the writes are the `backlog-*` actions. */
  z.object({
    op: z.literal('backlog'),
    sub: z.literal('list'),
    project: z.string().max(10).optional(),
    tag: z.array(z.string().max(40)).max(20).optional(),
    priority: z.array(BacklogPriority).optional(),
    flagged: z.boolean().optional(),
    status: z.array(BacklogStatus).optional(),
    q: z.string().max(200).optional(),
    sort: BacklogSort.optional(),
  }),
  /** Standing orders with full power (`aom ceo order invoke|decline|done`). */
  z.object({
    op: z.literal('order'),
    sub: z.enum(['invoke', 'decline', 'done']),
    entryId: z.uuid().optional(),
    wake: z.uuid().optional(),
    why: z.string().max(2000).optional(),
    confidence: z.number().min(0).max(1).optional(),
    /** `decline`: the question for the owner. */
    ask: z.string().max(2000).optional(),
    /** `done`: what happened, and the shell commands the turn ran. */
    summary: z.string().max(4000).optional(),
    commands: z.array(z.string().max(500)).max(200).optional(),
  }),
  /**
   * The runner's permission relay (docs section 14.1): `ask` raises the desk question "authorize this execution" and returns an
   * id, `poll` returns the answer. Only the runner's relay calls it, from an owner or order turn.
   */
  z.object({
    op: z.literal('permission'),
    sub: z.enum(['ask', 'poll']),
    askId: z.uuid().optional(),
    tool: z.string().max(200).optional(),
    /** The tool input, already redacted by the runner. */
    input: z.string().max(4000).optional(),
    reason: z.string().max(1000).optional(),
  }),
  /** `aom ceo devops --wait`: the state of a DevOps request the CEO filed. */
  z.object({ op: z.literal('devops_status'), requestId: z.uuid() }),
  /** `aom ceo dir add <path>`: an extra working directory of this conversation. */
  z.object({ op: z.literal('dir'), sub: z.enum(['add']), path: z.string().min(1).max(500) }),
  /** The runner reports that `aom runner restart` scheduled a restart (the server records and announces it). */
  z.object({ op: z.literal('restart'), reason: z.string().max(500).optional() }),
  /** `aom ceo act file-doc`, step 1: an upload ticket for the file's bytes (the runner then PUTs them; the server stages them). */
  z.object({
    op: z.literal('file_doc_begin'),
    name: z.string().min(1).max(500),
    size: z.number().int().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    title: z.string().trim().min(1).max(200),
    tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS).default([]),
    card: z.string().trim().min(1).max(40).optional(),
    project: z.string().trim().min(1).max(10).optional(),
  }),
]);
export type CeoRpc = z.infer<typeof CeoRpcSchema>;

export const CeoActResultSchema = z.object({
  status: z.enum(['executed', 'recommended', 'refused', 'dry_run', 'duplicate']),
  actionId: z.string().optional(),
  message: z.string(),
  mode: z.enum(['decided', 'recommended', 'refused']).optional(),
  deskItemId: z.string().optional(),
  wouldBe: z.enum(['decided', 'recommended', 'refused']).optional(),
  result: z.unknown().optional(),
});
export type CeoActResult = z.infer<typeof CeoActResultSchema>;

/** Terminal outcomes of a CEO shift (`aom ceo done|report`). */
export const CEO_OUTCOME = { done: 'ceo_done', report: 'ceo_report' } as const;
export const CeoDoneDataSchema = z.object({ summary: z.string().trim().min(1).max(8000) });
export const CeoReportDataSchema = z.object({
  /** Markdown report. */
  report: z.string().trim().min(1).max(40000),
});

/** What a CEO shift is for. */
export const CeoShiftSchema = z.object({
  purpose: z.enum(['wake', 'review']),
  batchId: z.uuid(),
  wakeIds: z.array(z.uuid()),
  /** The reasons, compact (untrusted text inside is already fenced in `brief`). */
  reasons: z.array(
    z.object({ reason: z.string(), urgency: z.string(), subject: z.string(), at: z.string() }),
  ),
  /** Fully rendered prompt body for the session (snapshot, events, memories, policy in plain words). */
  brief: z.string(),
  localDate: z.string().optional(),
  /**
   * Run the shift in the runner's read box (project clones read-only, no network but the model route). The server sets
   * it only from the CEO workstation's capability, never from wake text; a runner that cannot hold the box ignores it.
   */
  readBox: z.boolean().optional(),
});
export type CeoShift = z.infer<typeof CeoShiftSchema>;

/** `file-doc` params: the staged upload (its bytes are on the server) plus what it is filed as. */
export const FileDocParamsSchema = z
  .object({
    staged: z.uuid(),
    title: z.string().trim().min(1).max(200),
    tags: z.array(z.string().max(80)).max(DOCUMENT_MAX_TAGS).default([]),
    card: z.string().trim().min(1).max(40).optional(),
    project: z.string().trim().min(1).max(10).optional(),
  })
  .strict();
export type FileDocParams = z.infer<typeof FileDocParamsSchema>;

/** `approve-doc` params: the document, Ada's verdict and the one line the owner reads on the document. */
export const ApproveDocParamsSchema = z
  .object({
    doc: z.uuid(),
    verdict: z.enum(['approve', 'reject']).default('approve'),
    why: z.string().trim().min(3).max(200),
  })
  .strict();
export type ApproveDocParams = z.infer<typeof ApproveDocParamsSchema>;

/** `approve-step` params: the card at an approval step, Ada's decision and the note the owner reads in the report. */
export const ApproveStepParamsSchema = z
  .object({
    card: z.string().trim().min(1).max(60),
    // 'escalate' hands a design approval to the owner (check-ins and hands-on only; refused at hands-off).
    decision: z.enum(['approve', 'send_back', 'escalate']).default('approve'),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type ApproveStepParams = z.infer<typeof ApproveStepParamsSchema>;

/** `approve-devops` params: the DevOps approval item, Ada's decision and the note. */
export const ApproveDevopsParamsSchema = z
  .object({
    item: z.uuid(),
    decision: z.enum(['approve', 'reject']).default('approve'),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type ApproveDevopsParams = z.infer<typeof ApproveDevopsParamsSchema>;

/** `approve-recipe` params: the project key, the observed hash Ada judged, her decision and the note. */
export const ApproveRecipeParamsSchema = z
  .object({
    project: z.string().trim().min(2).max(10),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    decision: z.enum(['approve', 'reject']).default('approve'),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type ApproveRecipeParams = z.infer<typeof ApproveRecipeParamsSchema>;

/** `release-test` params: the waiting `deploy_release` Desk item and the note. */
export const ReleaseTestParamsSchema = z
  .object({
    item: z.uuid(),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type ReleaseTestParams = z.infer<typeof ReleaseTestParamsSchema>;

/** `approve-definition` params: the new-role approval item, Ada's decision and the note. */
export const ApproveDefinitionParamsSchema = z
  .object({
    item: z.uuid(),
    decision: z.enum(['approve', 'reject']).default('approve'),
    note: z.string().trim().min(3).max(1000),
  })
  .strict();
export type ApproveDefinitionParams = z.infer<typeof ApproveDefinitionParamsSchema>;

/** `finish-with-gap` params: the held requirement-gap item, Ada's decision, one gap per missing item and the note. */
export const FinishWithGapParamsSchema = z
  .object({
    item: z.uuid(),
    decision: z.enum(['finish', 'keep_open']).default('finish'),
    // `--gaps '<json>'` arrives as a string through the flat flag parsing.
    gaps: z
      .preprocess((v) => {
        if (typeof v !== 'string') return v;
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      }, z.array(GapFinishSchema).max(60))
      .default([]),
    note: z.string().trim().min(3).max(2000),
    /** The `gap_list` of the item as read (`aom ceo show desk-item`): the call is refused when the list changed since. */
    listKey: z.string().trim().min(8).max(80).optional(),
  })
  .strict();
export type FinishWithGapParams = z.infer<typeof FinishWithGapParamsSchema>;
