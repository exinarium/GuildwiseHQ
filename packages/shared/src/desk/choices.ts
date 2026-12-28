import { z } from 'zod';
import type { DeskItemKind, DeskOption } from '../events/desk.ts';

/**
 * The choices of every Desk item that asks the owner something, and the one recommended choice with a one-line reason.
 * One registry for the server (the Desk API `decision`), the web app (the recommended button), Ada and notifications.
 * A choice maps to an existing server call (`effect`); a note is never required.
 */

/** What pressing a choice does: the existing server call it maps to (never a new decision path). */
export const DeskChoiceEffectSchema = z.discriminatedUnion('via', [
  /** POST /api/desk/:id/answer (with the option id, or a fixed answer text). */
  z.object({ via: z.literal('answer'), optionId: z.string().optional(), text: z.string().optional() }),
  /** POST /api/desk/:id/resolve. */
  z.object({
    via: z.literal('resolve'),
    resolution: z.enum(['approved', 'rejected', 'acknowledged']),
    scope: z.enum(['once', 'always']).optional(),
    workstationId: z.string().optional(),
  }),
  /** POST /api/desk/:id/dismiss. */
  z.object({ via: z.literal('dismiss') }),
  /** POST /api/cards/:id/approval/{approve,send-back}. */
  z.object({ via: z.literal('approval'), action: z.enum(['approve', 'send_back']) }),
  /** POST /api/cards/:id/qa/{pass,skip,send-back}. */
  z.object({ via: z.literal('qa'), action: z.enum(['pass', 'skip', 'send_back']) }),
  z.object({ via: z.literal('journey_gate'), decision: z.enum(['approved', 'rejected']) }),
  z.object({
    via: z.literal('journey_wait'),
    action: z.enum(['extend', 'continue', 'cancel', 'resend-link']),
  }),
  z.object({ via: z.literal('phase_reopen') }),
  /** Decided where the passkey is given (the release sheet, the computer): the Desk shows the way there. */
  z.object({ via: z.literal('elsewhere'), where: z.enum(['release_sheet', 'workstation']) }),
  z.object({ via: z.literal('workstation_hold'), action: z.enum(['approve', 'deny']) }),
  z.object({ via: z.literal('ci'), action: z.enum(['run_ci', 'fix_card']) }),
  z.object({ via: z.literal('budget'), action: z.literal('override') }),
]);
export type DeskChoiceEffect = z.infer<typeof DeskChoiceEffectSchema>;

export const DeskChoiceSchema = z.object({
  /** Stable: an option id of the asker, or a registry id such as 'approved', 'send_back'. */
  id: z.string().min(1).max(80),
  /** The button text the Desk shows. */
  label: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
  effect: DeskChoiceEffectSchema,
  /** Needs the owner's passkey (reported from the server's existing rules; never decided here). */
  passkey: z.boolean(),
  /** A note is never required: 'optional' or 'none'. */
  note: z.enum(['optional', 'none']),
  /** Decided on the workstation itself or on the release sheet: the Desk shows the way there. */
  onWorkstation: z.boolean().optional(),
});
export type DeskChoice = z.infer<typeof DeskChoiceSchema>;

export const DeskRecommendedSchema = z.object({
  choiceId: z.string(),
  /** One line (max 200 characters, no line breaks). */
  reason: z.string().min(1).max(200),
  /** Who recommends: Ada (her recommendation on the item), the asker (--recommend), or the kind's standing default. */
  by: z.enum(['ada', 'asker', 'rule']),
  /**
   * A standing default whose reason is a fact about the step ("Nothing runs until you allow it."), not advice: shown as
   * a plain sentence, never after "Recommended". The choice it names stays the item's default.
   */
  fact: z.literal(true).optional(),
});
export type DeskRecommended = z.infer<typeof DeskRecommendedSchema>;

export const DeskItemDecisionSchema = z.object({
  choices: z.array(DeskChoiceSchema).min(1),
  /**
   * Null: nobody recommends. The kind has no standing default (a workstation hold), and neither Ada nor the asker
   * recommended.
   */
  recommended: DeskRecommendedSchema.nullable(),
});
export type DeskItemDecision = z.infer<typeof DeskItemDecisionSchema>;

/** Option ids of the card escalations (a parked loop, a repeated question, an unresolved conflict, stop-loss). */
export const CARD_ESCALATION_OPTIONS = {
  toBa: 'to_ba',
  retry: 'retry',
  cancel: 'cancel_card',
  resolved: 'resolved',
} as const;

/** The universal choices of a question: go on with best judgement, or close it. */
export const OWN_JUDGEMENT_CHOICE_ID = 'own_judgement';
export const OWN_JUDGEMENT_ANSWER = 'Go on with your best judgement; note the assumption on the card.';
export const DISMISS_CHOICE_ID = 'dismiss';

/** The texts the server records when the owner gives no note. */
export const DESK_DEFAULT_NOTE = {
  sendBack: 'Sent back from the Desk without a note.',
  reject: 'Rejected on the Desk.',
  reopen: 'Reopened from the Desk.',
} as const;

/** What the registry needs to know about one item. */
export interface DeskDecisionInput {
  kind: DeskItemKind;
  subkind: string | null;
  status: string;
  blocking: boolean;
  /** The server classifies the item as a decision (an approval or a decision subkind). */
  isDecision: boolean;
  options: ReadonlyArray<DeskOption>;
  /** The asker's recommended option id. */
  recommendation: string | null;
  /** The asker's one-line reason for it. */
  recommendationReason?: string | null;
  askerName?: string | null;
  /** Ada's recommendation on the item. */
  ada?: { option?: string | null; text?: string | null; reason?: string | null } | null;
  /** The CEO's configured name, for the reasons that name the CEO (Ada when not given). */
  ceoName?: string | null;
  /** Approving needs the owner's passkey (from the server's existing rules). */
  passkey?: boolean;
  /** The live data the defaults quote (CI repositories, a release version, a hold that cannot be relayed). */
  data?: Record<string, unknown> | null;
  releaseVersion?: string | null;
  /** `ci_blocked`: the live environment status offers "Create a fix card". */
  ciFixCard?: boolean;
  /** `workstation_hold`: the hold can be relayed from the Desk. */
  holdRelayed?: boolean;
}

/** `recommended` null: the kind has no standing recommendation (only Ada or the asker can recommend). */
type Built = {
  choices: DeskChoice[];
  recommended: { choiceId: string; reason: string; fact?: true } | null;
};

/** One registry entry: the choices of a kind/subkind and its standing recommendation. */
export interface DeskChoiceSpec {
  /** The subkind it covers, or `*<kind>` for the kind's fallback. */
  key: string;
  /** At least this many choices (2 for decisions, 1 for an acknowledgement). */
  min: 1 | 2;
  build: (input: DeskDecisionInput) => Built;
}

const c = (
  id: string,
  label: string,
  effect: DeskChoiceEffect,
  extra: Partial<Omit<DeskChoice, 'id' | 'label' | 'effect'>> = {},
): DeskChoice => ({ id, label, effect, passkey: false, note: 'none', ...extra });

const resolve = (resolution: 'approved' | 'rejected' | 'acknowledged') => ({
  via: 'resolve' as const,
  resolution,
});
const approved = (label: string, passkey = false) => c('approved', label, resolve('approved'), { passkey });
const rejected = (label: string, note: 'optional' | 'none' = 'none') =>
  c('rejected', label, resolve('rejected'), { note });
const acknowledged = (label = 'Acknowledge') => c('acknowledged', label, resolve('acknowledged'));
const dismiss = (label = 'Not needed any more') => c(DISMISS_CHOICE_ID, label, { via: 'dismiss' });
const ownJudgement = () =>
  c(
    OWN_JUDGEMENT_CHOICE_ID,
    'Use your own judgement',
    { via: 'answer', text: OWN_JUDGEMENT_ANSWER },
    { note: 'optional' },
  );
const rec = (choiceId: string, reason: string) => ({ choiceId, reason });

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** The CEO's configured name, Ada when none is set. */
const ceoNameOf = (i: DeskDecisionInput): string => str(i.ceoName) ?? 'Ada';

function storedOptions(input: DeskDecisionInput): DeskChoice[] {
  return input.options.map((o) =>
    c(
      o.id,
      o.label.slice(0, 120),
      { via: 'answer', optionId: o.id },
      {
        note: 'optional',
        ...(o.description ? { description: o.description.slice(0, 300) } : {}),
      },
    ),
  );
}

/** An approval with plain Approve / Reject buttons. */
function approveReject(
  key: string,
  labels: [string, string],
  def: 'approved' | 'rejected',
  reason: string | ((i: DeskDecisionInput) => string),
  /** The reason is a fact about the step, not advice (see `DeskRecommendedSchema.fact`). */
  fact = false,
): DeskChoiceSpec {
  return {
    key,
    min: 2,
    build: (i) => {
      const standing = rec(def, typeof reason === 'string' ? reason : reason(i));
      return {
        choices: [approved(labels[0], !!i.passkey), rejected(labels[1])],
        recommended: fact ? { ...standing, fact: true as const } : standing,
      };
    },
  };
}

/** Choices of a card escalation (a parked loop, a repeated question). */
function cardEscalation(key: string): DeskChoiceSpec {
  return {
    key,
    min: 2,
    build: () => ({
      choices: [
        c(
          CARD_ESCALATION_OPTIONS.toBa,
          'Send to the BA to rework the card',
          { via: 'answer', optionId: 'to_ba' },
          { note: 'optional' },
        ),
        c(
          CARD_ESCALATION_OPTIONS.retry,
          'Try again as it is',
          { via: 'answer', optionId: 'retry' },
          { note: 'optional' },
        ),
        c(
          CARD_ESCALATION_OPTIONS.cancel,
          'Cancel the card',
          { via: 'answer', optionId: 'cancel_card' },
          { note: 'optional' },
        ),
      ],
      recommended: rec('to_ba', 'Trying again unchanged repeats the loop; the BA rewrites the card first.'),
    }),
  };
}

/** Escalations that already store complete options: those, plus "Not needed any more". */
function optionEscalation(
  key: string,
  fallback: string | 'first_option',
  reason: string,
  withDismiss = true,
): DeskChoiceSpec {
  return {
    key,
    min: 2,
    build: (i) => {
      const choices = [...storedOptions(i), ...(withDismiss ? [dismiss()] : [])];
      const first = i.options[0]?.id;
      return {
        choices,
        recommended: rec(fallback === 'first_option' ? (first ?? DISMISS_CHOICE_ID) : fallback, reason),
      };
    },
  };
}

const PLATFORM_APPROVAL_REASON = (i: DeskDecisionInput) =>
  `Requested by ${i.askerName ?? 'the platform'}; the checks are in the item.`;

const SPECS: DeskChoiceSpec[] = [
  approveReject(
    'requirement_gap',
    ['Finish anyway', 'Keep it open'],
    'rejected',
    'Nothing is skipped: the card goes back to Build for the missing requirement.',
  ),
  approveReject(
    'large_merge',
    ['Approve merge', 'Reject'],
    'approved',
    'Review and the merge checks passed; the merge is what the card waits for.',
  ),
  {
    key: 'approval_step',
    min: 2,
    build: (i) => ({
      choices: [
        c('approved', 'Approve', { via: 'approval', action: 'approve' }, { passkey: !!i.passkey }),
        c('send_back', 'Send back', { via: 'approval', action: 'send_back' }, { note: 'optional' }),
      ],
      recommended: rec('approved', 'The card reached this step with its checks done; the summary is above.'),
    }),
  },
  {
    key: 'manual_qa',
    min: 2,
    build: () => ({
      choices: [
        c('pass', 'Pass', { via: 'qa', action: 'pass' }),
        c('skip', 'Skip the test', { via: 'qa', action: 'skip' }),
        c('send_back', 'Send back', { via: 'qa', action: 'send_back' }, { note: 'optional' }),
      ],
      recommended: rec('pass', 'Pass once the steps above work for you.'),
    }),
  },
  approveReject(
    'ceo_recommendation',
    ['Do it', 'Not now'],
    'approved',
    (i) => str(i.data?.reason)?.split('\n')[0] ?? `${ceoNameOf(i)} proposes this; the reason is above.`,
  ),
  approveReject(
    'taste_rule',
    ['Approve', 'Reject'],
    'approved',
    (i) => `Proposed by ${i.askerName ?? 'a colleague'}; you can edit the wording first.`,
  ),
  approveReject(
    'standing_order',
    ['Approve', 'Reject'],
    'approved',
    (i) => `Proposed by ${i.askerName ?? 'a colleague'}; you can edit the wording first.`,
  ),
  approveReject(
    'repo_create',
    ['Create repository', 'Reject'],
    'approved',
    'A card needs this repository to start.',
  ),
  approveReject(
    'pack_assignment',
    ['Allow the pack', 'Decline'],
    'approved',
    "Requested for this project's work.",
  ),
  {
    key: 'playbook_workstation',
    min: 2,
    build: (i) => {
      const ws = i.options.map((o) =>
        c(`ws:${o.id}`, `Start it on ${o.label}`.slice(0, 120), {
          via: 'resolve',
          resolution: 'approved',
          workstationId: o.id,
        }),
      );
      const choices = [...ws, rejected('Decline')];
      return {
        choices,
        recommended: rec(
          ws[0]?.id ?? 'rejected',
          ws[0] ? 'Your first computer that can run it.' : 'No computer can run it.',
        ),
      };
    },
  },
  {
    // A DevOps request: Allow once / Always allow (the switch goes on) when the request offers them, and Reject.
    key: 'devops',
    min: 2,
    build: (i) => {
      const once = i.data?.allowOnce !== false;
      const switchOnly = !once && i.data?.devopsSwitch === 'allowDocker';
      const always = i.data?.allowAlways === true || switchOnly;
      const choices = [
        ...(once
          ? [
              c(
                'once',
                'Allow once',
                { via: 'resolve', resolution: 'approved', scope: 'once' },
                { passkey: !!i.passkey },
              ),
            ]
          : []),
        ...(always
          ? [
              c(
                'always',
                switchOnly ? 'Turn on Docker' : 'Always allow',
                { via: 'resolve', resolution: 'approved', scope: 'always' },
                { passkey: !!i.passkey },
              ),
            ]
          : []),
        rejected('Reject'),
        // nothing can be allowed from the Desk (no exact command, no folder to open for good): close it instead
        ...(once || always ? [] : [dismiss()]),
      ];
      return {
        choices,
        recommended: once
          ? rec('once', 'Runs this one command; nothing else changes.')
          : always
            ? rec('always', 'Only the switch lets this request go on.')
            : rec('rejected', 'Nothing in this request can be allowed from the Desk.'),
      };
    },
  },
  approveReject('ceo_permission', ['Allow', 'Deny'], 'rejected', 'Nothing runs until you allow it.', true),
  approveReject(
    'size_exception',
    ['Approve', 'Reject'],
    'approved',
    'The architect asked to keep it as one PR.',
  ),
  {
    key: 'outbound',
    min: 2,
    build: () => ({
      choices: [approved('Approve'), rejected('Reject', 'optional')],
      recommended: rec('approved', 'The update is ready; you can edit it first.'),
    }),
  },
  approveReject('ship_release', ['Approve release', 'Reject'], 'approved', (i) =>
    i.releaseVersion ? `Releases version ${i.releaseVersion} as proposed.` : 'Releases the proposed version.',
  ),
  approveReject('platform_deploy_approval', ['Approve', 'Reject'], 'approved', PLATFORM_APPROVAL_REASON),
  approveReject('platform_downtime_approval', ['Approve', 'Reject'], 'approved', PLATFORM_APPROVAL_REASON),
  approveReject('agent_gate', ['Approve', 'Reject'], 'approved', PLATFORM_APPROVAL_REASON),
  approveReject('definition', ['Approve', 'Reject'], 'approved', PLATFORM_APPROVAL_REASON),
  approveReject(
    '*approval',
    ['Approve', 'Reject'],
    'rejected',
    'Nothing changes until you approve it.',
    true,
  ),
  {
    key: 'release_signature',
    min: 2,
    build: () => ({
      choices: [
        c(
          'sign',
          'Sign it',
          { via: 'elsewhere', where: 'release_sheet' },
          { passkey: true, onWorkstation: false },
        ),
        dismiss('Not this release'),
      ],
      recommended: rec('sign', 'This release waits only for your signature.'),
    }),
  },
  {
    key: '*tool',
    min: 2,
    build: (i) => {
      const onList = i.data?.onList === true;
      return {
        choices: [approved('Approve', i.data?.needsPasskey === true || !!i.passkey), rejected('Not now')],
        recommended: onList
          ? rec('approved', 'On the trusted list; stays inside the private space.')
          : rec('rejected', 'Not on the trusted list.'),
      };
    },
  },
  {
    key: 'workstation_hold',
    min: 2,
    build: (i) => ({
      choices: [
        c(
          'approve',
          'Approve',
          i.holdRelayed === false
            ? { via: 'elsewhere', where: 'workstation' }
            : { via: 'workstation_hold', action: 'approve' },
          { passkey: !!i.passkey, ...(i.holdRelayed === false ? { onWorkstation: true } : {}) },
        ),
        c('deny', 'Deny', { via: 'workstation_hold', action: 'deny' }),
      ],
      // No standing recommendation: the computer decides, and "nothing runs until you approve it" is a fact about the
      // step, not advice. The Desk says that in its own line.
      recommended: null,
    }),
  },
  {
    key: 'workstation_local_step',
    min: 1,
    build: () => ({
      choices: [acknowledged('Done: I ran it'), dismiss('Not now')],
      recommended: rec('acknowledged', 'The computer waits for this one command.'),
    }),
  },
  {
    key: 'ci_blocked',
    min: 2,
    build: (i) => {
      const repos = Array.isArray(i.data?.repos)
        ? (i.data.repos as Array<{ repoName?: unknown }>)
            .map((r) => str(r?.repoName))
            .filter((r): r is string => !!r)
        : [];
      const where = repos.length ? repos.slice(0, 3).join(', ') : 'its repositories';
      const reason = `CI fails on ${where}; the environment cannot update until it passes.`.slice(0, 200);
      return {
        choices: [
          c('run_ci', 'Run CI again', { via: 'ci', action: 'run_ci' }),
          // A second press returns the streak's existing fix card, so the choice is always safe to offer.
          c('fix_card', 'Create a card to fix CI', { via: 'ci', action: 'fix_card' }),
          acknowledged('Leave it: it closes when CI passes'),
        ],
        recommended: rec(i.ciFixCard ? 'fix_card' : 'run_ci', reason),
      };
    },
  },
  {
    key: 'phase_proposal',
    min: 2,
    build: () => ({
      choices: [approved('Confirm phase'), rejected('Reject')],
      recommended: rec('approved', 'The phase was proposed from the cards above; you can edit it first.'),
    }),
  },
  {
    key: 'phase_done',
    min: 1,
    build: (i) =>
      i.kind === 'approval'
        ? {
            choices: [
              approved('Approve the follow-ups'),
              rejected('Reject'),
              c('reopen', 'Reopen phase', { via: 'phase_reopen' }, { note: 'optional' }),
            ],
            recommended: rec('approved', 'The phase is done; the follow-ups come from its results.'),
          }
        : {
            choices: [
              acknowledged(),
              c('reopen', 'Reopen phase', { via: 'phase_reopen' }, { note: 'optional' }),
            ],
            recommended: rec('acknowledged', 'The phase is done; nothing else waits on it.'),
          },
  },
  {
    key: 'phase_results',
    min: 1,
    build: () => ({
      choices: [acknowledged()],
      recommended: rec('acknowledged', 'The results are in; nothing waits on them.'),
    }),
  },
  {
    key: 'journey_gate',
    min: 2,
    build: () => ({
      choices: [
        c('approve', 'Approve', { via: 'journey_gate', decision: 'approved' }),
        c('reject', 'Reject', { via: 'journey_gate', decision: 'rejected' }, { note: 'optional' }),
      ],
      recommended: rec('approve', 'The record reached this step; open the journey to check it first.'),
    }),
  },
  {
    key: 'journey_wait_escalated',
    min: 2,
    build: (i) => ({
      choices: [
        c('extend', 'Wait 1 more day', { via: 'journey_wait', action: 'extend' }),
        ...(i.data?.waitKind === 'gate'
          ? []
          : [c('continue', 'Continue the journey', { via: 'journey_wait', action: 'continue' })]),
        c('cancel', 'Cancel the journey', { via: 'journey_wait', action: 'cancel' }),
      ],
      recommended: rec('extend', 'One more day loses nothing.'),
    }),
  },
  {
    key: 'journey_wait_link',
    min: 1,
    build: () => ({
      choices: [
        c('resend', 'Make a new link', { via: 'journey_wait', action: 'resend-link' }),
        dismiss('Done'),
      ],
      recommended: rec('resend', 'The client needs a working link to go on.'),
    }),
  },
  cardEscalation('loop_parked'),
  cardEscalation('repeat_question'),
  cardEscalation('repeat_loop'),
  {
    key: 'conflict_unresolved',
    min: 2,
    // A repository conflict (no card) stores its own subset (no "Cancel the card"); its stored options are its buttons.
    build: (i) => ({
      choices:
        i.options.length > 0
          ? storedOptions(i)
          : [
              c(
                'resolved',
                'I resolved it: carry on',
                { via: 'answer', optionId: 'resolved' },
                { note: 'optional' },
              ),
              c('retry', 'Let DevOps try again', { via: 'answer', optionId: 'retry' }, { note: 'optional' }),
              c(
                'cancel_card',
                'Cancel the card',
                { via: 'answer', optionId: 'cancel_card' },
                { note: 'optional' },
              ),
            ],
      recommended: rec('retry', 'DevOps tries once more on the latest branch.'),
    }),
  },
  {
    key: 'stop_loss',
    min: 2,
    build: (i) => {
      const stored = storedOptions(i);
      const ids = new Set(stored.map((s) => s.id));
      const extra = [
        c('cancel_card', 'Cancel the card', { via: 'answer', optionId: 'cancel_card' }, { note: 'optional' }),
        c(
          'to_ba',
          'Send to the BA to split or rework',
          { via: 'answer', optionId: 'to_ba' },
          { note: 'optional' },
        ),
      ].filter((x) => !ids.has(x.id));
      const choices = [...stored, ...extra];
      return {
        choices,
        recommended: rec(stored[0]?.id ?? 'to_ba', "The architect's arbitration recommends one more round."),
      };
    },
  },
  optionEscalation('tester_loop', 'first_option', 'The builder fixes the cause the tester found.'),
  optionEscalation('needs_split', 'ba_again', 'The BA splits the card into smaller ones first.'),
  optionEscalation('needs_split_question', 'first_option', 'The architect recommends this.'),
  optionEscalation('backlog_triage', 'first_option', 'The first option is the triage suggestion.'),
  optionEscalation('environment_problem', 'first_option', 'The first option is the usual fix.'),
  optionEscalation('working_branch', 'first_option', 'The usual working branch of this repository.'),
  // with "Not needed any more", so an organization with one project still has two choices
  optionEscalation('unmapped_ticket', 'first_option', 'Closest match by name.'),
  {
    key: 'batch_question',
    min: 2,
    build: (i) => ({
      choices: [...storedOptions(i), ownJudgement(), dismiss()],
      recommended: rec(OWN_JUDGEMENT_CHOICE_ID, 'The batch goes on; the assumption is noted on the card.'),
    }),
  },
  {
    key: 'vault_conflict',
    min: 1,
    build: () => ({
      choices: [acknowledged('Conflict resolved, resume sync'), dismiss()],
      recommended: rec('acknowledged', 'Sync resumes once the conflict is resolved.'),
    }),
  },
  {
    key: '*question',
    min: 2,
    build: (i) => ({
      choices: [...storedOptions(i), ownJudgement(), dismiss()],
      recommended: rec(
        i.options[0]?.id ?? OWN_JUDGEMENT_CHOICE_ID,
        i.options[0]
          ? 'The first option the asker gave.'
          : 'The asker goes on and notes the assumption on the card.',
      ),
    }),
  },
  {
    key: '*escalation',
    min: 2,
    build: (i) => ({
      choices: [...storedOptions(i), ownJudgement(), dismiss()],
      recommended: rec(
        i.options[0]?.id ?? OWN_JUDGEMENT_CHOICE_ID,
        i.options[0]
          ? 'The first option the asker gave.'
          : 'The work goes on and the assumption is noted on the card.',
      ),
    }),
  },
  {
    key: 'budget_paused',
    min: 1,
    build: () => ({
      choices: [
        c('override', 'Override for this month', { via: 'budget', action: 'override' }),
        acknowledged(),
      ],
      recommended: rec('acknowledged', 'The budget is there to stop spending; raise it only on purpose.'),
    }),
  },
  {
    key: 'repo_create_failed',
    min: 1,
    build: () => ({
      choices: [approved('Retry'), acknowledged()],
      recommended: rec('approved', 'A retry usually succeeds once the cause is fixed.'),
    }),
  },
  {
    key: 'release_failed',
    min: 1,
    build: () => ({
      choices: [approved('Retry'), acknowledged()],
      recommended: rec('approved', 'A retry usually succeeds once the cause is fixed.'),
    }),
  },
  {
    key: '*alert',
    min: 1,
    build: () => ({
      choices: [acknowledged()],
      recommended: rec('acknowledged', 'Seen; nothing else is needed.'),
    }),
  },
];

/** The registry: every kind/subkind that asks the owner something. */
export const DESK_CHOICE_SPECS: ReadonlyArray<DeskChoiceSpec> = SPECS;

/** Every subkind the registry knows (the list test iterates it). */
export const DESK_CHOICE_SUBKINDS: readonly string[] = SPECS.map((s) => s.key).filter(
  (k) => !k.startsWith('*'),
);

/** Kinds that always ask something (even when not blocking). */
const ASKING_KINDS: ReadonlySet<string> = new Set(['question', 'escalation', 'tool']);

/** The item asks the owner something: a decision, a blocking item, a question, an escalation or a tool request. */
export function deskItemAsks(
  i: Pick<DeskDecisionInput, 'kind' | 'subkind' | 'blocking' | 'isDecision'>,
): boolean {
  if (i.kind === 'rating') return false;
  if (i.subkind === 'phase_proposal' || i.subkind === 'phase_done' || i.subkind === 'journey_gate')
    return true;
  if (i.subkind === 'journey_wait_escalated' || i.subkind === 'journey_wait_link') return true;
  return i.isDecision || i.blocking || ASKING_KINDS.has(i.kind);
}

/** The registry entry for an item: its subkind's entry, else its kind's fallback. */
export function deskChoiceSpecOf(kind: string, subkind: string | null): DeskChoiceSpec | null {
  if (subkind) {
    const hit = SPECS.find((s) => s.key === subkind);
    if (hit) return hit;
  }
  return SPECS.find((s) => s.key === `*${kind}`) ?? null;
}

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`‘“]+/, '')
    .replace(/["'`’”.!\s]+$/, '')
    .trim();
}

/** One line, at most 200 characters. */
function oneLine(s: string): string {
  const line = (s.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().replace(/\s+/g, ' ');
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** The choice a recommendation maps to: an exact choice id, or an exact (normalised) label. Never "contains". */
export function choiceOfRecommendation(
  choices: ReadonlyArray<DeskChoice>,
  rec: { option?: string | null; text?: string | null } | null | undefined,
): DeskChoice | null {
  if (!rec) return null;
  if (rec.option) {
    const hit = choices.find((ch) => ch.id === rec.option);
    if (hit) return hit;
  }
  if (rec.text) {
    const t = normalise(rec.text);
    if (!t) return null;
    return choices.find((ch) => normalise(ch.label) === t || ch.id === t) ?? null;
  }
  return null;
}

/** The minimum number of choices of the item's registry entry (2 for decisions). */
export function deskChoiceMin(kind: string, subkind: string | null): number {
  return deskChoiceSpecOf(kind, subkind)?.min ?? 2;
}

/**
 * The decision of an open item that asks the owner something: its complete choices and the one recommended choice.
 * Precedence: Ada's recommendation, then the asker's, then the registry's standing default; no recommended choice for a
 * kind without a standing default. Null for closed items and for items that ask nothing.
 */
export function deskDecisionFor(input: DeskDecisionInput): DeskItemDecision | null {
  if (input.status !== 'open') return null;
  if (!deskItemAsks(input)) return null;
  const spec = deskChoiceSpecOf(input.kind, input.subkind);
  if (!spec) return null;
  const built = spec.build(input);
  if (built.choices.length === 0) return null;
  const ada = choiceOfRecommendation(built.choices, input.ada);
  if (ada) {
    const reason = oneLine(input.ada?.reason ?? '') || `${ceoNameOf(input)} recommends this.`;
    return { choices: built.choices, recommended: { choiceId: ada.id, reason, by: 'ada' } };
  }
  const asker = input.recommendation ? built.choices.find((ch) => ch.id === input.recommendation) : undefined;
  if (asker) {
    const reason =
      oneLine(input.recommendationReason ?? '') ||
      `${input.askerName ?? 'The asker'} recommends this option.`;
    return {
      choices: built.choices,
      recommended: { choiceId: asker.id, reason: oneLine(reason), by: 'asker' },
    };
  }
  if (!built.recommended) return { choices: built.choices, recommended: null };
  const standing = built.recommended;
  const fallback = built.choices.find((ch) => ch.id === standing.choiceId) ?? built.choices[0];
  return {
    choices: built.choices,
    recommended: {
      choiceId: (fallback as DeskChoice).id,
      reason: oneLine(standing.reason) || 'Recommended.',
      by: 'rule',
      ...(standing.fact ? { fact: true as const } : {}),
    },
  };
}

/** What a creator stores on a new item: the registry's answer choices as options, and its recommendation with the reason. */
export interface DeskStoredChoices {
  options: DeskOption[];
  recommendation: string;
  recommendationReason: string;
}

/**
 * The options, recommendation and one-line reason a creator stores for a kind/subkind whose choices are answers
 * (a parked loop, a repeated question, an unresolved conflict): the same ids and labels as the registry's buttons, so
 * the stored item, the Desk API and the answer path agree. Null when the entry has no answer choices.
 */
export function deskStoredChoices(kind: DeskItemKind, subkind: string): DeskStoredChoices | null {
  const spec = deskChoiceSpecOf(kind, subkind);
  if (!spec) return null;
  const built = spec.build({
    kind,
    subkind,
    status: 'open',
    blocking: true,
    isDecision: false,
    options: [],
    recommendation: null,
  });
  const options = built.choices.flatMap((ch) =>
    ch.effect.via === 'answer' && ch.effect.optionId ? [{ id: ch.effect.optionId, label: ch.label }] : [],
  );
  const recommended = built.recommended;
  if (!recommended || !options.some((o) => o.id === recommended.choiceId)) return null;
  return {
    options,
    recommendation: recommended.choiceId,
    recommendationReason: oneLine(recommended.reason),
  };
}
