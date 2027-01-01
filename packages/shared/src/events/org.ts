import { z } from 'zod';
import { OrgModeSchema } from '../orgs/mode.ts';
import { OrgFeatureSchema, OrgLimitsSchema } from '../orgs/plans.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/** Request metadata a super admin's action carries into the platform audit log. */
export const EventMetaSchema = z
  .object({ ip: z.string().max(64).optional(), userAgent: z.string().max(400).optional() })
  .optional();
export type EventMeta = z.infer<typeof EventMetaSchema>;

export const OrgStatusSchemaEv = z.enum(['trial', 'active', 'suspended', 'cancelled']);
const Features = z.record(z.string(), z.boolean());

/**
 * Organization events (docs/design/organizations.md section 3), stream `org-<orgId>`, audience `org` unless noted.
 * Platform events by a super admin carry `meta` for the audit log.
 */
export const orgEvents = [
  defineEvent(
    'OrganizationCreated',
    z.object({
      orgId: Id,
      name: z.string().min(1).max(120),
      ownerUserId: Id,
      plan: z.string().min(1),
      status: OrgStatusSchemaEv,
      limits: OrgLimitsSchema,
      trialEndsAt: IsoDate.optional(),
      licenseExpiresAt: IsoDate.optional(),
      features: Features.default({}),
      createdVia: z.enum(['legacy_migration', 'invitation', 'cli', 'signup']),
      invitationId: Id.optional(),
      /** Created as a simulation organization by a super admin (mock workstation, never billed). */
      simulation: z.boolean().optional(),
      /** How the organization works (absent = `dev`). */
      mode: OrgModeSchema.optional(),
    }),
  ),
  defineEvent(
    'OrganizationRenamed',
    z.object({ orgId: Id, name: z.string().min(1).max(120), by: Id.optional() }),
  ),
  defineEvent(
    'OrgMemberAdded',
    z.object({
      orgId: Id,
      userId: Id,
      role: z.enum(['owner', 'admin', 'member']),
      via: z.enum(['invitation', 'migration', 'bootstrap']),
      invitationId: Id.optional(),
      invitedBy: Id.optional(),
      projectIds: z.array(Id).optional(),
    }),
  ),
  defineEvent(
    'OrgMemberRoleChanged',
    z.object({ orgId: Id, userId: Id, role: z.enum(['admin', 'member']), by: Id.optional() }),
  ),
  defineEvent(
    'OrgMemberRemoved',
    z.object({
      orgId: Id,
      userId: Id,
      reason: z.enum(['removed', 'left', 'deactivated']),
      by: Id.optional(),
    }),
  ),
  defineEvent(
    'OrgOwnershipTransferred',
    z.object({
      orgId: Id,
      fromUserId: Id,
      toUserId: Id,
      /** Set when a super admin transferred the ownership (support case); the reason is mandatory then. */
      reason: z.string().max(500).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent(
    'OrgStatusChanged',
    z.object({
      orgId: Id,
      status: OrgStatusSchemaEv,
      reason: z.string().min(1).max(200),
      note: z.string().max(1000).optional(),
      previous: z.object({ status: OrgStatusSchemaEv, reason: z.string().nullable() }).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent(
    'OrgPlanChanged',
    z.object({
      orgId: Id,
      plan: z.string().min(1),
      limitsReset: z.boolean().default(false),
      previous: z.object({ plan: z.string() }).optional(),
      /** The limits and features the plan defaults gave, when `limitsReset`. */
      limits: OrgLimitsSchema.optional(),
      features: Features.optional(),
      note: z.string().max(1000).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent(
    'OrgLimitsSet',
    z.object({
      orgId: Id,
      limits: OrgLimitsSchema,
      previous: OrgLimitsSchema.optional(),
      note: z.string().max(1000).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent(
    'OrgDatesSet',
    z.object({
      orgId: Id,
      trialEndsAt: IsoDate.nullable(),
      licenseExpiresAt: IsoDate.nullable(),
      graceDays: z.number().int().min(0).max(90).optional(),
      previous: z
        .object({
          trialEndsAt: IsoDate.nullable(),
          licenseExpiresAt: IsoDate.nullable(),
          graceDays: z.number().int(),
        })
        .optional(),
      note: z.string().max(1000).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent(
    'OrgFeaturesSet',
    z.object({
      orgId: Id,
      /** `null` puts the feature back to the plan default. */
      features: z.partialRecord(OrgFeatureSchema, z.boolean().nullable()),
      previous: Features.optional(),
      note: z.string().max(1000).optional(),
      meta: EventMetaSchema,
    }),
  ),
  /** Owner decision 7: the Owner can require two-factor login of every member of the organization. */
  defineEvent('OrgTwoFactorPolicySet', z.object({ orgId: Id, required: z.boolean(), by: Id })),
  /**
   * A member chose the view they see (`dev` = Software view, `business` = Business view) in one organization, or `null`
   * to follow the organization default again. A view is presentation only: this event changes nothing else.
   */
  defineEvent(
    'OrgMemberViewSet',
    z.object({ orgId: Id, userId: Id, view: OrgModeSchema.nullable(), previous: OrgModeSchema.nullable() }),
  ),
  /** An Owner or Admin set the organization's DEFAULT VIEW (Software or Business). Presentation only: nothing else changes. */
  defineEvent('OrgModeSet', z.object({ orgId: Id, mode: OrgModeSchema, previous: OrgModeSchema, by: Id })),
  /**
   * The organization's own reply address for messages journeys send to people outside. It counts only after someone
   * opened the confirmation link mailed to it. It is the firm's business address, not data of a person outside.
   */
  defineEvent(
    'OrgReplyAddressRequested',
    z.object({ orgId: Id, address: z.string().min(3).max(254), by: Id }),
  ),
  defineEvent('OrgReplyAddressVerified', z.object({ orgId: Id, address: z.string().min(3).max(254) })),
  defineEvent('OrgReplyAddressCleared', z.object({ orgId: Id, by: Id })),
  /**
   * The Owner switched the organization-level consent "Share diagnostic data with Guildwise" on or off
   * (docs/design/ceo-blog-topics.md section 11). `consentVersion` is the version of the consent text that was shown.
   */
  defineEvent(
    'OrgDiagnosticsSharingSet',
    z.object({ orgId: Id, on: z.boolean(), consentVersion: z.string().min(1).max(40), by: Id }),
  ),
  /**
   * A super admin turned simulation mode on or off for an organization (also: changed its pace). A simulation
   * organization runs on the server's simulated workstation, is never billed and can be wiped completely.
   */
  defineEvent(
    'OrgSimulationSet',
    z.object({
      orgId: Id,
      enabled: z.boolean(),
      pace: z.enum(['fast', 'normal', 'slow']).optional(),
      by: Id.optional(),
      note: z.string().max(1000).optional(),
      meta: EventMetaSchema,
    }),
  ),
  /**
   * A simulation organization was wiped with all its data. The only event kept of it: the organization's other events
   * are deleted (the single exception to the append-only log, restricted to simulation organizations). Scope: no org.
   */
  defineEvent(
    'SimulationOrgWiped',
    z.object({
      orgId: Id,
      orgName: z.string().min(1),
      by: Id,
      memberEmails: z.array(z.string()),
      deletedUserEmails: z.array(z.string()),
      counts: z.record(z.string(), z.number().int()),
      backupNote: z.string().max(500).optional(),
      meta: EventMetaSchema,
    }),
  ),
  defineEvent('PlatformOrgViewed', z.object({ orgId: Id, meta: EventMetaSchema })),
  /** The super admin edited the plan catalogue or the billing settings (for example add-on prices and tax settings). */
  defineEvent(
    'PlatformBillingChanged',
    z.object({
      what: z.enum(['plan', 'settings']),
      key: z.string().max(60).optional(),
      before: z.record(z.string(), z.unknown()),
      after: z.record(z.string(), z.unknown()),
      note: z.string().max(500),
      meta: EventMetaSchema,
    }),
  ),
] as const;
