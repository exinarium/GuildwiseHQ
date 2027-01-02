import { z } from 'zod';
import { CalendarDate, LedgerScope } from '../events/ledger.ts';
import { EnforcedBy } from '../ledger/rule-packs.ts';
import { IsoTime } from './common.ts';

export const LedgerEntryDtoSchema = z.object({
  id: z.uuid(),
  scope: LedgerScope,
  projectId: z.uuid().nullable(),
  projectKey: z.string().nullable(),
  cardId: z.uuid().nullable(),
  cardRef: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  sourceDeskItemId: z.uuid().nullable(),
  vaultPath: z.string().nullable(),
  createdByKind: z.string(),
  createdByName: z.string().nullable(),
  supersededBy: z.uuid().nullable(),
  createdAt: IsoTime,
  /** 1 until the first edit (backlog #74). */
  version: z.number().int().default(1),
  editedAt: IsoTime.nullable().default(null),
  editedByName: z.string().nullable().default(null),
  /** Set once the entry was retired (never injected into prompts or found by a search). */
  retiredAt: IsoTime.nullable().default(null),
  retiredReason: z.string().nullable().default(null),
  /** Live orders that this one may contradict (flagged on save). */
  conflictsWith: z.array(z.uuid()).default([]),
  /** The caller may retire this entry. */
  canRetire: z.boolean().default(false),
  /** The caller may edit this entry (a live standing order they may manage). */
  canEdit: z.boolean().default(false),
  /** Optional date the owner wants to look at this entry again. */
  reviewDate: CalendarDate.nullable().default(null),
  /** Computed by the server: live, has a review date, and the date is today or earlier. */
  reviewDue: z.boolean().default(false),
  /** When the owner last confirmed the entry at a review. */
  reviewedAt: IsoTime.nullable().default(null),
  /** Set when the entry came from a rule pack (business mode). */
  rulePack: z.object({ id: z.string(), name: z.string(), ruleId: z.string() }).nullable().optional(),
  /** Standing orders: how the rule is held (business mode shows it as a badge). */
  enforcedBy: EnforcedBy.optional(),
  /** Full-text rank when a query was given. */
  rank: z.number().optional(),
  /** The consultation whose shared outcome this entry records. */
  consultationId: z.uuid().nullable().optional(),
  /** Standing orders: whether the CEO may enforce this order with full power (docs/design/ceo-front-door.md section 3.4). */
  fullPower: z
    .object({
      state: z.enum(['none', 'authorized', 'voided', 'revoked']),
      /** The wording the Owner marked (sha256 of title and body); `current` tells whether it still equals the live text. */
      versionHash: z.string().nullable(),
      current: z.boolean(),
      scope: z
        .object({ projectIds: z.array(z.uuid()).nullable(), triggers: z.array(z.string()).optional() })
        .nullable(),
      covers: z.array(z.string()),
      authorizedAt: IsoTime.nullable(),
      voidReason: z.string().nullable(),
      /** The Owner may mark this order (it is his, or an Admin escalated it, or he approved it on the desk). */
      eligible: z.boolean(),
      /** Why it is not eligible (an Admin's order: ask the Owner to take it over). */
      ineligibleReason: z.string().nullable(),
      /** An Admin escalated it to the Owner. */
      escalated: z.boolean(),
    })
    .optional(),
});
export type LedgerEntryDto = z.infer<typeof LedgerEntryDtoSchema>;

export const LedgerQuerySchema = z.object({
  q: z.string().max(500).optional(),
  projectId: z.uuid().optional(),
  scope: z.enum(['all', 'feature', 'decision', 'standing_order']).default('all'),
  /** Also list retired entries (the web page greys them out). */
  includeRetired: z.enum(['true', 'false']).optional(),
  /** Only entries that are due for review. */
  due: z.enum(['true', 'false']).optional(),
});
export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;

export const LedgerListResponseSchema = z.object({ entries: z.array(LedgerEntryDtoSchema) });
export type LedgerListResponse = z.infer<typeof LedgerListResponseSchema>;

/** `POST /api/ledger`: the manager adds requirements and standing orders without a question prompting it. */
export const CreateLedgerEntryRequestSchema = z
  .object({
    scope: LedgerScope,
    projectId: z.uuid().optional(),
    cardId: z.uuid().optional(),
    title: z.string().min(1).max(300),
    body: z.string().min(1).max(20000),
    tags: z.array(z.string().min(1).max(60)).max(20).default([]),
    /**
     * What to do when a near-duplicate standing order exists: `refuse` (default, 409 with a pointer to the existing
     * entry) or `merge` (the existing entry takes the new wording; nothing new is saved).
     */
    onDuplicate: z.enum(['refuse', 'merge']).optional(),
    /** Optional review date (today or later). */
    reviewDate: CalendarDate.optional(),
  })
  .refine((v) => v.scope === 'standing_order' || !!v.projectId || !!v.cardId, {
    message: 'feature and decision entries need a projectId or a cardId',
    path: ['projectId'],
  });
export type CreateLedgerEntryRequest = z.infer<typeof CreateLedgerEntryRequestSchema>;

export const CreateLedgerEntryResponseSchema = z.object({
  entry: LedgerEntryDtoSchema,
  /** True when the entry merged into an existing near-duplicate instead of being added. */
  merged: z.boolean().optional(),
  /** Live entries this standing order may contradict; it was saved and one desk item raised. */
  conflictsWith: z.array(z.uuid()).optional(),
});

/** `POST /api/ledger/:id/retire`: withdraw an entry with a reason (optionally naming the entry that replaces it). */
export const RetireLedgerEntryRequestSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  supersededBy: z.uuid().optional(),
});
export type RetireLedgerEntryRequest = z.infer<typeof RetireLedgerEntryRequestSchema>;

/** `PATCH /api/ledger/:id`: edit a live standing order. At least one of title, body, tags. */
export const EditLedgerEntryRequestSchema = z
  .object({
    title: z.string().min(1).max(300).optional(),
    body: z.string().min(1).max(20000).optional(),
    tags: z.array(z.string().min(1).max(60)).max(20).optional(),
    /** The Owner re-authorizes the new wording for full power in the same edit (any other edit voids the authority). */
    keepFullPower: z.boolean().optional(),
    /** A new review date (today or later); null clears it. Never voids full power. */
    reviewDate: CalendarDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined || v.body !== undefined || v.tags !== undefined || v.reviewDate !== undefined,
    { message: 'give a new title, text, tags or review date' },
  );
export type EditLedgerEntryRequest = z.infer<typeof EditLedgerEntryRequestSchema>;

/** `POST /api/ledger/:id/review`: the owner confirms a due entry; a later review date, or null for none. */
export const ReviewLedgerEntryRequestSchema = z.object({ reviewDate: CalendarDate.nullable() });
export type ReviewLedgerEntryRequest = z.infer<typeof ReviewLedgerEntryRequestSchema>;

/** The server's calendar date (UTC) for review dates: the one "today" the ledger uses. */
export const ledgerToday = (now: Date): string => now.toISOString().slice(0, 10);

/** Due for review: the entry is live and its date is today or earlier (YYYY-MM-DD strings compare as dates). */
export const isReviewDue = (
  e: { reviewDate: string | null; retired?: boolean; superseded?: boolean },
  today: string,
): boolean => !!e.reviewDate && !e.retired && !e.superseded && e.reviewDate <= today;

/** One wording of a standing order, newest first; `current` is the one agents are briefed with. */
export const LedgerVersionDtoSchema = z.object({
  version: z.number().int(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  /** When this wording came into force, and who wrote it. */
  savedAt: IsoTime,
  savedByName: z.string().nullable(),
  current: z.boolean(),
});
export type LedgerVersionDto = z.infer<typeof LedgerVersionDtoSchema>;

export const LedgerHistoryResponseSchema = z.object({
  entry: LedgerEntryDtoSchema,
  versions: z.array(LedgerVersionDtoSchema),
});
export type LedgerHistoryResponse = z.infer<typeof LedgerHistoryResponseSchema>;

export const EditLedgerEntryResponseSchema = z.object({ entry: LedgerEntryDtoSchema });

/** `POST /api/ledger/:id/authorize` (Owner only): the CEO may enforce this order with full power. */
export const AuthorizeStandingOrderRequestSchema = z.object({
  /** The wording the Owner saw: refused when the live wording has changed since. */
  versionHash: z.string().length(64),
  scope: z
    .object({
      projectIds: z.array(z.uuid()).nullable().default(null),
      triggers: z.array(z.string().max(60)).max(20).optional(),
    })
    .default({ projectIds: null }),
  /** The owner-reserved keys the order may act on (ticked explicitly). */
  covers: z.array(z.string().max(60)).max(20).default([]),
});
export type AuthorizeStandingOrderRequest = z.infer<typeof AuthorizeStandingOrderRequestSchema>;

/** `POST /api/ledger/:id/escalate` (Admin): ask the Owner to take this order over as his own. */
export const EscalateStandingOrderRequestSchema = z.object({ note: z.string().trim().max(1000).default('') });

/** Rule packs (business mode): the list, a preview with the status of each rule, install and remove results. */
export const RulePackSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  kind: z.enum(['general', 'industry']),
  industry: z.enum(['real_estate', 'accounting', 'law']).nullable(),
  ruleCount: z.number().int(),
  installed: z.boolean(),
});
export type RulePackSummary = z.infer<typeof RulePackSummarySchema>;
export const RulePackListResponseSchema = z.object({ packs: z.array(RulePackSummarySchema) });
export type RulePackListResponse = z.infer<typeof RulePackListResponseSchema>;

export const RulePackRuleStatus = z.enum(['new', 'installed', 'edited', 'covered', 'may_conflict']);
export type RulePackRuleStatus = z.infer<typeof RulePackRuleStatus>;
export const RulePackPreviewSchema = RulePackSummarySchema.extend({
  rules: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      body: z.string(),
      enforcedBy: EnforcedBy,
      status: RulePackRuleStatus,
      /** The org's own rules a `covered` or `may_conflict` rule meets. */
      existing: z.array(z.object({ id: z.string(), title: z.string() })).default([]),
    }),
  ),
});
export type RulePackPreview = z.infer<typeof RulePackPreviewSchema>;

export const RulePackInstallResultSchema = z.object({
  added: z.array(z.string()),
  kept: z.array(z.string()),
  skipped: z.array(z.object({ ruleId: z.string(), existingId: z.string(), existingTitle: z.string() })),
  flagged: z.array(z.string()),
});
export type RulePackInstallResult = z.infer<typeof RulePackInstallResultSchema>;

export const RulePackRemoveResultSchema = z.object({
  retired: z.array(z.string()),
  kept: z.array(z.string()),
});
export type RulePackRemoveResult = z.infer<typeof RulePackRemoveResultSchema>;

// ---- Industry bundles (one install or uninstall for an industry's rule pack, playbooks, templates, samples) ----

export const IndustryBundleSummarySchema = z.object({
  id: z.string(),
  industry: z.enum(['real_estate', 'accounting', 'law']),
  name: z.string(),
  description: z.string(),
  version: z.number().int(),
  installed: z.boolean(),
  installedAt: IsoTime.nullable(),
  counts: z.object({
    rules: z.number().int(),
    playbooks: z.number().int(),
    knowledgeTemplates: z.number().int(),
    sampleData: z.number().int(),
    journeyTemplates: z.number().int(),
  }),
});
export type IndustryBundleSummary = z.infer<typeof IndustryBundleSummarySchema>;
export const IndustryBundleListResponseSchema = z.object({ bundles: z.array(IndustryBundleSummarySchema) });
export type IndustryBundleListResponse = z.infer<typeof IndustryBundleListResponseSchema>;

const IndustryBundleMemberDoc = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['new', 'present']),
  existingId: z.string().nullable(),
});

export const IndustryBundlePreviewSchema = IndustryBundleSummarySchema.extend({
  rulePack: RulePackPreviewSchema,
  playbooks: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      description: z.string(),
      status: z.enum(['new', 'present']),
      scheduleId: z.string().nullable(),
    }),
  ),
  knowledgeTemplates: z.array(IndustryBundleMemberDoc),
  sampleData: z.array(IndustryBundleMemberDoc),
  journeyTemplates: z.array(z.object({ id: z.string(), name: z.string() })),
  /** Install would fail: fix these first. */
  blockers: z.array(z.object({ code: z.enum(['project_required', 'no_project']), message: z.string() })),
});
export type IndustryBundlePreview = z.infer<typeof IndustryBundlePreviewSchema>;

export const InstallIndustryBundleRequestSchema = z
  .object({
    /** Project the playbook cards are made in; only needed with more than one active project. */
    projectId: z.uuid().optional(),
    /** Default: the organization's time zone. */
    timezone: z.string().min(1).max(60).optional(),
  })
  .default({});
export type InstallIndustryBundleRequest = z.infer<typeof InstallIndustryBundleRequestSchema>;

export const IndustryBundleInstallResultSchema = z.object({
  status: z.enum(['installed', 'already_installed']),
  /** null: the rule pack was already installed before the bundle (left as it is), or nothing was installed. */
  rulePack: RulePackInstallResultSchema.nullable(),
  playbooks: z.object({
    added: z.array(z.object({ key: z.string(), scheduleId: z.string() })),
    present: z.array(z.object({ key: z.string(), scheduleId: z.string() })),
  }),
  documents: z.object({
    added: z.array(
      z.object({ memberId: z.string(), docId: z.string(), kind: z.enum(['template', 'sample']) }),
    ),
    present: z.array(z.object({ memberId: z.string(), existingId: z.string() })),
  }),
  journeyTemplates: z.array(z.string()),
});
export type IndustryBundleInstallResult = z.infer<typeof IndustryBundleInstallResultSchema>;

export const IndustryBundleRemoveResultSchema = z.object({
  removed: z.object({
    ruleEntries: z.array(z.string()),
    schedules: z.array(z.string()),
    documents: z.array(z.string()),
  }),
  /** Created by the bundle but changed by the organization since: never removed. */
  kept: z.array(
    z.object({
      kind: z.enum(['rule', 'playbook', 'document']),
      id: z.string(),
      title: z.string(),
      reason: z.enum(['edited', 'present_before_install']),
    }),
  ),
  /** Already removed by the organization before the uninstall. */
  gone: z.array(z.object({ kind: z.enum(['rule', 'playbook', 'document']), id: z.string() })),
});
export type IndustryBundleRemoveResult = z.infer<typeof IndustryBundleRemoveResultSchema>;
