import type { ActionClass, CeoInverse, OwnerReservedKey, PolicyVerdict } from '@aom/shared';
import type { z } from 'zod';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import type { AppendInput } from '../eventstore/types.ts';
import type { CeoState } from './state.ts';

/** Everything an action adapter needs. `owner` is the principal whose rights the CEO borrows (the org Owner). */
export interface ActionEnv {
  ctx: Ctx;
  orgId: string;
  ceo: CeoState;
  agentId: string;
  agentName: string;
  owner: AuthSession['user'];
  actionId: string;
  now: Date;
  /** Evidence ids the call cites (set by the engine before `prepare`). */
  evidence: string[];
  /** The confidence the call carried (set by the engine before `prepare`). */
  confidence?: number | undefined;
  /** The reason the call carried (set by the engine before `prepare`); `consult-refuse` passes it to the asker. */
  reason?: string | undefined;
  /** The wake batch or chat thread the action belongs to. */
  batchId?: string | undefined;
  chatThreadId?: string | undefined;
  /** Where the call comes from (the server derived it): the owner's turn, a standing order's turn, or a wake. */
  originKind?: 'owner' | 'order' | 'wake' | undefined;
  /** The wake that led to the call may carry outside text. */
  untrusted?: boolean | undefined;
  /** The owner turn the call belongs to. */
  turnId?: string | undefined;
  /** The Owner pressed Accept on the recommendation that made this call: it is his own decision. */
  acceptedFrom?: string | undefined;
}

/** What `prepare` found out about the subject: it feeds the policy gate and the audit row. */
export interface Prepared {
  subjectKind: string;
  subjectId: string;
  subjectLabel: string;
  /** The desk mode the policy gives the item (answers and triage). */
  deskMode?: 'decide' | 'recommend' | 'never' | undefined;
  reservedKey?: OwnerReservedKey | null | undefined;
  /** The decision needs a cited ledger entry or owner rule. */
  needsEvidence?: boolean | undefined;
  /** A hard condition of this action failed: the call is refused with this message (no policy involved). */
  refuse?: string | undefined;
  /** Rate limits specific to the action (text), checked after the generic ones. */
  limitReached?: string | undefined;
  /** What to remember for `execute` (looked-up rows). */
  data?: Record<string, any> | undefined;
  /**
   * Values `prepare` adds to the call's params before it is recorded: the audit and a recommendation store them, and an
   * accepted recommendation runs again with them.
   */
  pinParams?: Record<string, unknown> | undefined;
  /** The policy class this call really belongs to (applying an HR recommendation may be a hire, a model change or a firing). */
  classOverride?: ActionClass | undefined;
  /** An order turn's call whose wake the order's scope pre-filter already bounded: not "triggered by outside text". */
  trustedByScope?: boolean | undefined;
  /** The call must be a decision, never a recommendation on the owner's Desk: refused with this message instead. */
  noRecommendation?: string | undefined;
  /** The decision is taken because of the involvement settings: what the report files it under. */
  involvement?:
    | {
        matter: string;
        basis: 'level' | 'switch' | 'go_with_recommendations' | 'handover' | 'policy';
        change?: {
          kind: 'card_diff' | 'commit' | 'pull_request' | 'design_report';
          cardId?: string;
          sha?: string;
        };
      }
    | undefined;
  /** A switch at "Ask me" keeps this for the owner (the switch label): "go with your recommendations" never lifts it. */
  ownerKeeps?: string | undefined;
  /** The key of the situation this decision is about (decision memory): the same key means "the same situation again". */
  situation?: string | undefined;
  /** The agent the action is about, for per-agent counters. */
  targetAgentId?: string | undefined;
  /**
   * The subject bounds these actions itself (a consultation's own round limit and deadline): the per-subject daily cap does
   * not apply to them. The hourly cap and every other check still do.
   */
  boundedBySubject?: boolean | undefined;
  /** What makes an open recommendation of this class "the same one again" when the subject id cannot (default: the subject id). */
  recommendKey?: string | undefined;
  /** The call deploys to a production target or a live environment (owner-only for a wake). */
  production?: boolean | undefined;
  /**
   * A DevOps request that names production work (production, a deploy, a release or a rollback). It only picks the
   * reason of an owner-only refusal: it counts only together with reservedKey 'devops_destructive'.
   */
  devopsProduction?: boolean | undefined;
  /**
   * The call acts on the CEO agent herself (owner-only for a wake). Set before any own refusal, so the owner-only floor
   * records the attempt.
   */
  targetsSelf?: boolean | undefined;
  /** The call reads something owner-only (secrets, server or runner logs). */
  secretRead?: boolean | undefined;
}

export interface Executed {
  message: string;
  result: Record<string, unknown>;
  inverse?: CeoInverse | undefined;
}

export interface ActionDef<P = any> {
  cls: ActionClass;
  /** The action returns an inverse the owner can undo. Absent counts as irreversible: "go with your recommendations" never lifts it (GW2-07 4.3). */
  undoable?: boolean | ((p: P, prepared: Prepared) => boolean) | undefined;
  /** Refusals (prepare's or the command's) are written to the audit log too, under their own idempotency key. */
  auditRefusals?: boolean | undefined;
  /** Human sentence for a recommendation: "Pause Ada (3 failed shifts)". */
  describe(p: P, prepared: Prepared): string;
  schema: z.ZodType<P>;
  /** Reads only (through `env.ctx.pool`): the gateway decides before anything is written. */
  prepare(env: ActionEnv, p: P): Promise<Prepared>;
  /** Writes through the existing command functions, each in its own transaction (they take the append lock themselves). */
  execute(env: ActionEnv, p: P, prepared: Prepared): Promise<Executed>;
  /**
   * Replaces the Desk recommendation: the recommendation is recorded on the subject itself (never an inline card, never a
   * Desk item), so there is no accept path that could later run the action.
   */
  recommend?(
    env: ActionEnv,
    p: P,
    prepared: Prepared,
    verdict: PolicyVerdict,
  ): Promise<{ events: AppendInput[]; message: string }>;
}
