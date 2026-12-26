import { NEVER_REASON_TEXT } from './never.ts';

/**
 * The never-list of the public API (API-1 section 5.1): what no key can ever do, whatever its scopes. The `never` and
 * `enforced` texts are the design's table, word for word (a test compares them with the design). The server checks it
 * on every `/api/v1` write before the command runs; nothing in a request (header, query parameter, body flag, key
 * scope) switches it off.
 */
export const NEVER_BY_KEY = Object.freeze([
  {
    code: 'owner_reserved',
    never:
      'Every **owner-reserved** matter (`OWNER_RESERVED_KEYS`, all 14: `completion_action`, `manual_qa`, `finalize_merge`, `outbound`, `production_deploy`, `devops_destructive`, `budget_paused`, `definition_approval`, `taste_rules`, `vault_conflict`, `repo_create`, `mass_cancel`, `working_branch`, `release_publish`). This holds **at every involvement level and whatever is delegated to Ada**: a delegation to Ada (`policy.delegated`, an involvement switch at "Ada decides", an order\'s `covers`) is never a delegation to a key',
    enforced:
      'Gate: `reservedKeyOfDesk(kind, subkind) !== null` → refuse. Card fields: `completionAction` cannot be written. `mass_cancel`: a cancel that would close more than 3 cards (with children), or a 4th cancel by the same key within 1 hour, is refused. `finalize_merge`: no move into the finalize or done stage',
  },
  {
    code: 'involvement_owner',
    never:
      'Every decision the owner keeps **at his involvement level** (GW2-07): the kinds whose switch is "Ask me" among design approval, hiring and new roles, release steps (recipes), release to test, release to production, sensitive code (if built). Also everything on GW2-07\'s "Always yours" list (`HARD_NEVER`: CEO policy and settings, members, security, billing, secrets, widening agent permissions, MCP grants, project deletion, DevOps firing, budget raise or override)',
    enforced:
      'Gate: `involvementKindOfDesk(item)` (new; it reads `involvementSwitch(orgId, kind)` once GWP-416..419 build it; until then every switch reads as "Ask me", which is Hands-on). No route exists for any `HARD_NEVER` class',
  },
  {
    code: 'recipe_approval',
    never:
      '**Recipe approvals**: approving or rejecting a delivery recipe (`approveRecipe`, `/projects/:id/delivery/approve` and `/reject`), CI check approvals and grants (`/ci-checks/:repoId/approve`, `/grants`), test-service egress (`RecipeApproval`), and the Desk sub-kind `recipe_approval`',
    enforced: 'No route. Gate: sub-kind in `KEY_NEVER_SUBKINDS`',
  },
  {
    code: 'security_approval',
    never:
      "**Security approvals**: every Desk item at level `grant` (`devops`, `workstation_hold`, `workstation_local_step`, `grant_request`, CEO permission, governance gate, definitions, pack assignment, standing orders, playbook workstation, feature override, suspicious role), every `STEP_UP_APPROVALS` sub-kind, every `secret_access` item, Ada's `ceo/permissions` answers, keys, members, passkeys, 2FA, provider keys and secrets",
    enforced: 'Gate: level reason `grant`/`secret_access`/`step_up`. No route',
  },
  {
    code: 'passkey_level',
    never:
      '**Every Desk item whose level is "Needs your passkey"** (`deskLevelOf(...).level === \'passkey\'`): merges, releases and deploys, secrets and access, grants, spending, deletion, untrusted tools, unlisted and unreadable items',
    enforced:
      'Gate, first check. A `passkey` field in any body is refused with 400 `passkey_not_accepted`. No route issues a passkey challenge to a key',
  },
  {
    code: 'plan_approval',
    never:
      '**Plan approvals**, although they are routine for a person: `approval_step` (design gate and owner approval), phase proposals, topics, needs-split, taste rules, project-skills review, pack review',
    enforced: 'Gate: level reason `plan`',
  },
  {
    code: 'ada_authority',
    never:
      'Anything that teaches or steers Ada as the owner does: corrections and undo (`/ceo/corrections`, `/ceo/actions/:id/undo`), memories, standing orders, the CEO policy, involvement, hand-overs, pausing Ada, an owner turn or an inline confirmation',
    enforced:
      "No route. Desk answers by a key are always ledger scope `decision`; `standing_order` and `remember` are not in the API's body. Ada chat is a wake with `untrusted: true`, never an `owner` origin",
  },
  {
    code: 'production',
    never:
      'Any deploy to a target marked `production`, releasing a queued run (`releaseFromQueue`), rollback (`requestRollback`), publishing a release',
    enforced:
      '`POST /test-deploys` refuses before calling `requestDeployRun` when any resolved target of the environment is production. No route for the rest',
  },
  {
    code: 'budget_extension',
    never:
      'Giving a stuck card more attempts or budget (`stop_loss`, `tester_loop` extension answers, `size_exception`)',
    enforced:
      'Gate: sub-kind in `KEY_NEVER_SUBKINDS` (spending-like, although `stop_loss` is a routine question for a person)',
  },
  {
    code: 'card_governance',
    never:
      "Changing a card's completion action, decision policy, design-gate switch, owner, risk tier or manual QA. Any card in a project outside the key's `project_ids`",
    enforced:
      '`PATCH /cards` body has no such fields; those keys are rejected with 403 `never_by_key`. Project check → 404',
  },
] as const);

export type NeverByKeyCode = (typeof NEVER_BY_KEY)[number]['code'];

export const NEVER_BY_KEY_CODES: readonly NeverByKeyCode[] = Object.freeze(NEVER_BY_KEY.map((n) => n.code));

export const isNeverByKeyCode = (v: unknown): v is NeverByKeyCode =>
  typeof v === 'string' && (NEVER_BY_KEY_CODES as readonly string[]).includes(v);

/** The message of a `never_by_key` refusal, per code. The Desk gate's texts are reused as they are. */
export const NEVER_BY_KEY_MESSAGE: Readonly<Record<NeverByKeyCode, string>> = Object.freeze({
  owner_reserved: NEVER_REASON_TEXT.owner_reserved,
  involvement_owner: NEVER_REASON_TEXT.involvement_owner,
  recipe_approval: NEVER_REASON_TEXT.recipe_approval,
  security_approval: NEVER_REASON_TEXT.security_approval,
  passkey_level: NEVER_REASON_TEXT.passkey_level,
  plan_approval: NEVER_REASON_TEXT.plan_approval,
  ada_authority: 'Only the owner can do this, in Guildwise (teaching and steering Ada)',
  production: 'Only the owner can do this, in Guildwise (production)',
  budget_extension: NEVER_REASON_TEXT.budget_extension,
  card_governance: 'Only the owner can do this, in Guildwise (card governance)',
});

/** Card fields a key never writes (API-1 5.1 `card_governance`); a body carrying one is refused. */
export const CARD_GOVERNANCE_FIELDS: Readonly<Record<string, NeverByKeyCode>> = Object.freeze({
  completionAction: 'card_governance',
  decisionPolicy: 'card_governance',
  designGate: 'card_governance',
  ownerUserId: 'card_governance',
  riskTier: 'card_governance',
  riskTierOverridden: 'card_governance',
  manualQa: 'card_governance',
});
