import type { EventOf, EventType } from '@aom/shared';
import { exec, one } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import type { Projector, StoredEvent } from '../eventstore/types.ts';

/**
 * Platform audit log (docs/design/organizations.md section 9): a projection of every event a super admin caused, the
 * system's licensing actions, organization creation and ownership transfers. Append-only by construction (it is
 * rebuilt from the event log, which is append-only) and kept forever (owner decision 9/10).
 */

const ev = <T extends EventType>(e: StoredEvent) => e.event as EventOf<T>;

async function isSuperAdmin(tx: Tx, e: StoredEvent): Promise<boolean> {
  if (e.actor.kind !== 'user' || !e.actor.id) return false;
  const u = await one<{ kind: string }>(tx, 'SELECT kind FROM users WHERE id=$1', [e.actor.id]);
  return u?.kind === 'super_admin';
}

const orgName = async (tx: Tx, orgId: string | null | undefined, fallback?: string): Promise<string> => {
  if (!orgId) return fallback ?? 'an organization';
  const o = await one<{ name: string }>(tx, 'SELECT name FROM organizations WHERE id=$1', [orgId]);
  return o?.name ?? fallback ?? 'an organization';
};
const userName = async (tx: Tx, userId: string | null | undefined): Promise<string> => {
  if (!userId) return 'someone';
  const u = await one<{ display_name: string; email: string }>(
    tx,
    'SELECT display_name, email FROM users WHERE id=$1',
    [userId],
  );
  return u ? `${u.display_name} <${u.email}>` : 'a user';
};

interface Entry {
  action: string;
  orgId?: string | null | undefined;
  targetUserId?: string | null | undefined;
  invitationId?: string | null | undefined;
  summary: string;
  details?: Record<string, unknown>;
  meta?: { ip?: string | undefined; userAgent?: string | undefined } | undefined;
}

async function write(tx: Tx, e: StoredEvent, x: Entry): Promise<void> {
  const system = e.actor.kind !== 'user';
  await exec(
    tx,
    `INSERT INTO platform_audit_log (seq, at, actor_kind, actor_user_id, action, org_id, target_user_id, invitation_id,
       summary, details, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (seq) DO NOTHING`,
    [
      e.seq.toString(),
      e.createdAt,
      system ? 'system' : 'user',
      system ? null : e.actor.id,
      x.action,
      x.orgId ?? null,
      x.targetUserId ?? null,
      x.invitationId ?? null,
      x.summary,
      JSON.stringify(x.details ?? {}),
      x.meta?.ip ?? null,
      x.meta?.userAgent ?? null,
    ],
  );
}

/** Wraps a projector: it only writes when the actor is a super admin (or the system, for licensing actions). */
const byPlatform =
  (fn: (tx: Tx, e: StoredEvent) => Promise<Entry | null>, opts: { system?: boolean } = {}): Projector =>
  async (tx, e) => {
    if (!(await isSuperAdmin(tx, e)) && !(opts.system && e.actor.kind === 'system')) return;
    const x = await fn(tx, e);
    if (x) await write(tx, e, x);
  };
const always =
  (fn: (tx: Tx, e: StoredEvent) => Promise<Entry | null>): Projector =>
  async (tx, e) => {
    const x = await fn(tx, e);
    if (x) await write(tx, e, x);
  };

const STATUS_VERB: Record<string, string> = {
  suspended: 'Suspended',
  cancelled: 'Cancelled',
  active: 'Reactivated',
  trial: 'Set to trial:',
};

const limitDiff = (
  before: Record<string, number | null> | undefined,
  after: Record<string, number | null>,
): string => {
  const names: Record<string, string> = {
    maxMembers: 'members',
    maxWorkstations: 'workstations',
    maxAgents: 'agents',
    maxProjects: 'projects',
  };
  const out: string[] = [];
  for (const k of Object.keys(names)) {
    const a = before?.[k] ?? null;
    const b = after[k] ?? null;
    if (a !== b) out.push(`${names[k]} ${a ?? 'unlimited'} -> ${b ?? 'unlimited'}`);
  }
  return out.join(', ') || 'no change';
};

export const platformAuditProjectors: Record<string, Projector> = {
  OrganizationCreated: always(async (tx, e) => {
    const p = ev<'OrganizationCreated'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      targetUserId: p.ownerUserId,
      invitationId: p.invitationId,
      summary: `Organization ${p.name} created (${p.createdVia.replace('_', ' ')}), owner ${await userName(tx, p.ownerUserId)}`,
      details: { plan: p.plan, status: p.status, createdVia: p.createdVia },
    };
  }),
  OrgSimulationSet: byPlatform(async (tx, e) => {
    const p = ev<'OrgSimulationSet'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `${p.enabled ? 'Turned simulation on for' : 'Turned simulation off for'} ${await orgName(tx, p.orgId)}${p.pace ? ` (pace ${p.pace})` : ''}${p.note ? `: ${p.note}` : ''}`,
      details: { enabled: p.enabled, pace: p.pace ?? null, note: p.note ?? null },
      meta: p.meta,
    };
  }),
  PlatformTeamDesignated: byPlatform(
    async (tx, e) => {
      const p = ev<'PlatformTeamDesignated'>(e).payload;
      return {
        action: e.event.type,
        orgId: p.orgId ?? null,
        summary: p.orgId
          ? `Designated ${await orgName(tx, p.orgId)} as the platform team organization${e.actor.kind === 'system' ? ' (server config)' : ''}`
          : `Cleared the platform team organization${e.actor.kind === 'system' ? ' (server config)' : ''}`,
        details: { projectId: p.projectId },
      };
    },
    { system: true },
  ),
  // Kept forever (the wiped organization's own events are gone): org_id stays empty so nothing links back to it.
  SimulationOrgWiped: always(async (_tx, e) => {
    const p = ev<'SimulationOrgWiped'>(e).payload;
    return {
      action: e.event.type,
      orgId: null,
      summary: `Wiped the simulation organization ${p.orgName} with all its data (${p.memberEmails.length} member${p.memberEmails.length === 1 ? '' : 's'}, ${p.deletedUserEmails.length} account${p.deletedUserEmails.length === 1 ? '' : 's'} deleted)`,
      details: {
        orgId: p.orgId,
        orgName: p.orgName,
        memberEmails: p.memberEmails,
        deletedUserEmails: p.deletedUserEmails,
        counts: p.counts,
        backupNote: p.backupNote ?? null,
      },
      meta: p.meta,
    };
  }),
  OrgOwnershipTransferred: always(async (tx, e) => {
    const p = ev<'OrgOwnershipTransferred'>(e).payload;
    const viaPlatform = await isSuperAdmin(tx, e);
    return {
      action: e.event.type,
      orgId: p.orgId,
      targetUserId: p.toUserId,
      summary: `Ownership of ${await orgName(tx, p.orgId)} moved from ${await userName(tx, p.fromUserId)} to ${await userName(tx, p.toUserId)}${p.reason ? `: ${p.reason}` : ''}`,
      details: {
        fromUserId: p.fromUserId,
        toUserId: p.toUserId,
        reason: p.reason ?? null,
        byPlatform: viaPlatform,
      },
      meta: p.meta,
    };
  }),
  OrgStatusChanged: byPlatform(
    async (tx, e) => {
      const p = ev<'OrgStatusChanged'>(e).payload;
      const name = await orgName(tx, p.orgId);
      const system = e.actor.kind === 'system';
      const summary =
        system && p.reason === 'trial_ended'
          ? `Trial ended for ${name}, suspended`
          : system && p.reason === 'license_expired'
            ? `Licence expired for ${name}, suspended`
            : `${STATUS_VERB[p.status] ?? p.status} ${name}: ${p.reason}${p.note ? ` (${p.note})` : ''}`;
      return {
        action: e.event.type,
        orgId: p.orgId,
        summary,
        details: {
          before: p.previous ?? null,
          after: { status: p.status, reason: p.reason },
          note: p.note ?? null,
        },
        meta: p.meta,
      };
    },
    { system: true },
  ),
  OrgPlanChanged: byPlatform(async (tx, e) => {
    const p = ev<'OrgPlanChanged'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Changed ${await orgName(tx, p.orgId)} plan: ${p.previous?.plan ?? '?'} -> ${p.plan}${p.limitsReset ? ' (limits and flags reset)' : ''}`,
      details: {
        before: p.previous ?? null,
        after: { plan: p.plan, limitsReset: p.limitsReset },
        note: p.note ?? null,
      },
      meta: p.meta,
    };
  }),
  OrgLimitsSet: byPlatform(async (tx, e) => {
    const p = ev<'OrgLimitsSet'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Changed ${await orgName(tx, p.orgId)} limits: ${limitDiff(p.previous, p.limits)}`,
      details: { before: p.previous ?? null, after: p.limits, note: p.note ?? null },
      meta: p.meta,
    };
  }),
  OrgDatesSet: byPlatform(async (tx, e) => {
    const p = ev<'OrgDatesSet'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Changed ${await orgName(tx, p.orgId)} dates: trial ends ${p.trialEndsAt?.slice(0, 10) ?? 'never'}, licence expires ${p.licenseExpiresAt?.slice(0, 10) ?? 'never'}`,
      details: {
        before: p.previous ?? null,
        after: {
          trialEndsAt: p.trialEndsAt,
          licenseExpiresAt: p.licenseExpiresAt,
          graceDays: p.graceDays ?? null,
        },
        note: p.note ?? null,
      },
      meta: p.meta,
    };
  }),
  OrgFeaturesSet: byPlatform(async (tx, e) => {
    const p = ev<'OrgFeaturesSet'>(e).payload;
    const list = Object.entries(p.features)
      .map(([k, v]) => `${k} ${v === null ? 'default' : v ? 'on' : 'off'}`)
      .join(', ');
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Changed ${await orgName(tx, p.orgId)} features: ${list}`,
      details: { before: p.previous ?? null, after: p.features, note: p.note ?? null },
      meta: p.meta,
    };
  }),
  OrganizationRenamed: byPlatform(async (tx, e) => {
    const p = ev<'OrganizationRenamed'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Renamed an organization to ${p.name}`,
      details: { name: p.name },
    };
  }),
  OrgInvitationCreated: byPlatform(async (_tx, e) => {
    const p = ev<'OrgInvitationCreated'>(e).payload;
    if (p.kind !== 'new_org') return null;
    return {
      action: e.event.type,
      invitationId: p.invitationId,
      summary: `Invited ${p.email} to start the organization ${p.proposedOrgName ?? ''}`.trim(),
      details: { terms: p.orgTerms ?? null },
      meta: p.meta,
    };
  }),
  InvitationResent: byPlatform(async (tx, e) => {
    const p = ev<'InvitationResent'>(e).payload;
    const inv = await one<{ kind: string; email: string }>(
      tx,
      'SELECT kind, email FROM invitations WHERE id=$1',
      [p.invitationId],
    );
    if (inv?.kind !== 'new_org') return null;
    return {
      action: e.event.type,
      invitationId: p.invitationId,
      summary: `Resent the invitation to ${inv.email}`,
    };
  }),
  InvitationRevoked: byPlatform(async (tx, e) => {
    const p = ev<'InvitationRevoked'>(e).payload;
    const inv = await one<{ kind: string; email: string }>(
      tx,
      'SELECT kind, email FROM invitations WHERE id=$1',
      [p.invitationId],
    );
    if (inv?.kind !== 'new_org') return null;
    return {
      action: e.event.type,
      invitationId: p.invitationId,
      summary: `Revoked the invitation to ${inv.email}`,
    };
  }),
  UserDeactivated: byPlatform(async (tx, e) => {
    const p = ev<'UserDeactivated'>(e).payload;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary: `Deactivated ${await userName(tx, p.userId)}`,
      meta: p.meta,
    };
  }),
  SignupAbandoned: always(async (_tx, e) => {
    const p = ev<'SignupAbandoned'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      targetUserId: p.userId,
      summary: p.verified
        ? `Removed the sign-up ${p.displayName} <${p.email}> (verified, no card saved within 14 days) and its empty organization ${p.orgName}`
        : `Removed the unverified sign-up ${p.displayName} <${p.email}> and its empty organization ${p.orgName}`,
      details: { registeredAt: p.registeredAt, verified: p.verified === true },
    };
  }),
  UserReactivated: byPlatform(async (tx, e) => {
    const p = ev<'UserReactivated'>(e).payload;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary: `Reactivated ${await userName(tx, p.userId)}`,
      meta: p.meta,
    };
  }),
  // 1.10.0 (R2, R3): every reset is audited, whoever made it (an Owner, a super admin, the console).
  TwoFactorDisabled: always(async (tx, e) => {
    const p = ev<'TwoFactorDisabled'>(e).payload;
    if (p.reason !== 'reset') return null;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary: `Reset two-factor login of ${await userName(tx, p.userId)}${e.actor.kind === 'system' ? ' (server console)' : ''}`,
      meta: p.meta,
    };
  }),
  PasswordChanged: always(async (tx, e) => {
    const p = ev<'PasswordChanged'>(e).payload;
    if (p.via !== 'reset_link' && p.via !== 'cli') return null;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary:
        p.via === 'cli'
          ? `Reset the password of ${await userName(tx, p.userId)} on the server console`
          : `${await userName(tx, p.userId)} set a new password from a reset link`,
      details: { via: p.via },
      meta: p.meta,
    };
  }),
  PasswordResetLinkSent: byPlatform(async (tx, e) => {
    const p = ev<'PasswordResetLinkSent'>(e).payload;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary: `Sent a password reset link to ${await userName(tx, p.userId)}`,
      meta: p.meta,
    };
  }),
  // ---- blog: every write is audited, API writes with the key as the actor
  BlogPostSubmitted: always(async (_tx, e) => {
    const p = ev<'BlogPostSubmitted'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog post submitted${p.origin.apiKeyId ? ' by an API key' : p.origin.system ? ' by the blog writer' : ''}: ${p.content.title}`,
      details: { postId: p.postId, slug: p.content.slug, origin: p.origin, warnings: p.warnings },
    };
  }),
  BlogPostImported: always(async (_tx, e) => {
    const p = ev<'BlogPostImported'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog post carried over from the old install: ${p.content.title}`,
      details: { postId: p.postId, slug: p.content.slug, publishedAt: p.publishedAt, bundle: p.bundle },
    };
  }),
  BlogPostRevised: always(async (_tx, e) => {
    const p = ev<'BlogPostRevised'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog post revised: ${p.content.title}`,
      details: { postId: p.postId, slug: p.content.slug, by: p.by },
    };
  }),
  BlogPostCoverChosen: always(async (tx, e) => {
    const p = ev<'BlogPostCoverChosen'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Blog post cover ${p.generated ? (p.generated.assetKey ? 'chosen' : 'brief stored') : 'cleared'}: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, assetKey: p.generated?.assetKey ?? null, by: p.by },
    };
  }),
  BlogPostStockCoverChosen: always(async (tx, e) => {
    const p = ev<'BlogPostStockCoverChosen'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Blog post switched to a stock cover: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, key: p.key, by: p.by },
    };
  }),
  CoverRegenerationRequested: always(async (tx, e) => {
    const p = ev<'CoverRegenerationRequested'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.blogPostId]);
    return {
      action: e.event.type,
      summary: `New cover pictures requested: ${post?.title ?? p.blogPostId}`,
      details: { subject: p.subject, blogPostId: p.blogPostId, briefEdited: !!p.brief },
    };
  }),
  BlogPostCoverComposed: always(async (tx, e) => {
    const p = ev<'BlogPostCoverComposed'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    const why =
      p.reason === 'title_changed'
        ? ' (title changed)'
        : p.reason === 'background_changed'
          ? ' (picture changed)'
          : '';
    return {
      action: e.event.type,
      summary: `Blog post image ${p.composed ? 'made' : `removed${why}`}: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, assetKey: p.composed?.assetKey ?? null, reason: p.reason ?? null },
    };
  }),
  BlogPostPublished: always(async (tx, e) => {
    const p = ev<'BlogPostPublished'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Blog post ${p.auto ? 'auto-published' : 'published'}: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, auto: p.auto },
    };
  }),
  BlogPostRejected: always(async (tx, e) => {
    const p = ev<'BlogPostRejected'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Blog post rejected: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, reason: p.reason },
    };
  }),
  BlogPostUnpublished: always(async (tx, e) => {
    const p = ev<'BlogPostUnpublished'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM blog_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Blog post unpublished: ${post?.title ?? p.postId}`,
      details: { postId: p.postId },
    };
  }),
  BlogSettingsChanged: always(async (_tx, e) => {
    const p = ev<'BlogSettingsChanged'>(e).payload;
    const c = p.change;
    const parts: string[] = [];
    if (c.enabled !== undefined)
      parts.push(c.enabled ? 'blog switched ON' : 'blog switched OFF (kill switch)');
    if (c.autoPublishFrom !== undefined)
      parts.push(`auto-publish from ${c.autoPublishFrom?.slice(0, 10) ?? 'never'}`);
    if (c.holdHours !== undefined) parts.push(`hold ${c.holdHours} h`);
    if (c.digestEnabled !== undefined) parts.push(`digest ${c.digestEnabled ? 'on' : 'off'}`);
    return { action: e.event.type, summary: `Blog settings: ${parts.join(', ')}`, details: { change: c } };
  }),
  BlogWriterSettingsChanged: always(async (_tx, e) => {
    const p = ev<'BlogWriterSettingsChanged'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog writer settings: ${Object.keys(p.change).join(', ')}`,
      details: { change: p.change },
    };
  }),
  BlogTopicQueued: always(async (_tx, e) => {
    const p = ev<'BlogTopicQueued'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog topic queued (${p.origin}): ${p.question}`,
      details: { topicId: p.topicId, area: p.area, origin: p.origin },
    };
  }),
  BlogTopicRejected: always(async (_tx, e) => {
    const p = ev<'BlogTopicRejected'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog topic removed from the queue: ${p.reason}`,
      details: { topicId: p.topicId, reason: p.reason },
    };
  }),
  BlogTopicDeclined: always(async (_tx, e) => {
    const p = ev<'BlogTopicDeclined'>(e).payload;
    return {
      action: e.event.type,
      summary: `Blog topic declined by the writer: ${p.reason}`,
      details: { topicId: p.topicId, runId: p.runId },
    };
  }),
  OrgModeSet: always(async (tx, e) => {
    const p = ev<'OrgModeSet'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      targetUserId: p.by,
      summary: `Organization mode set to ${p.mode === 'business' ? 'Business' : 'Developer'} for ${await orgName(tx, p.orgId)}`,
      details: { mode: p.mode, previous: p.previous },
    };
  }),
  OrgDiagnosticsSharingSet: always(async (tx, e) => {
    const p = ev<'OrgDiagnosticsSharingSet'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      targetUserId: p.by,
      summary: `Diagnostic data sharing ${p.on ? 'switched on' : 'switched off'} for ${await orgName(tx, p.orgId)}`,
      details: { on: p.on, consentVersion: p.consentVersion },
    };
  }),
  ApiKeyCreated: always(async (_tx, e) => {
    const p = ev<'ApiKeyCreated'>(e).payload;
    return {
      action: e.event.type,
      summary: `API key created: ${p.name} (${p.prefix}...) with ${p.scopes.join(', ')}`,
      details: { keyId: p.keyId, scopes: p.scopes, expiresAt: p.expiresAt ?? null },
    };
  }),
  ApiKeyRevoked: always(async (_tx, e) => {
    const p = ev<'ApiKeyRevoked'>(e).payload;
    return { action: e.event.type, summary: 'API key revoked', details: { keyId: p.keyId } };
  }),
  SocialPostSubmitted: always(async (_tx, e) => {
    const p = ev<'SocialPostSubmitted'>(e).payload;
    return {
      action: e.event.type,
      summary: `${p.kind === 'video' ? 'Video' : 'Release'} post drafted${p.origin.system ? ' by the blog writer' : ''}: ${p.content.title}`,
      details: { postId: p.postId, kind: p.kind, ref: p.ref, origin: p.origin },
    };
  }),
  SocialPostImported: always(async (_tx, e) => {
    const p = ev<'SocialPostImported'>(e).payload;
    return {
      action: e.event.type,
      summary: `Release post carried over from the old install: ${p.content.title}`,
      details: { postId: p.postId, kind: p.kind, ref: p.ref, bundle: p.bundle },
    };
  }),
  SocialPostRevised: always(async (_tx, e) => {
    const p = ev<'SocialPostRevised'>(e).payload;
    return {
      action: e.event.type,
      summary: `Release post edited: ${p.content.title}`,
      details: { postId: p.postId },
    };
  }),
  SocialPostReviewRequested: always(async (tx, e) => {
    const p = ev<'SocialPostReviewRequested'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM social_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Release post sent to review: ${post?.title ?? p.postId}`,
      details: { postId: p.postId },
    };
  }),
  SocialPostApproved: always(async (tx, e) => {
    const p = ev<'SocialPostApproved'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM social_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Release post approved: ${post?.title ?? p.postId}`,
      details: { postId: p.postId },
    };
  }),
  SocialPostRejected: always(async (tx, e) => {
    const p = ev<'SocialPostRejected'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM social_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Release post rejected: ${post?.title ?? p.postId}`,
      details: { postId: p.postId },
    };
  }),
  VideoPostSubmitted: always(async (_tx, e) => {
    const p = ev<'VideoPostSubmitted'>(e).payload;
    return {
      action: e.event.type,
      summary: `Video ${p.format === 'short' ? 'Short ' : ''}drafted${p.origin.system ? ' by the blog writer' : ''}: ${p.meta.title}`,
      details: { postId: p.postId, kind: p.kind, format: p.format, ref: p.ref, origin: p.origin },
    };
  }),
  VideoPostImported: always(async (_tx, e) => {
    const p = ev<'VideoPostImported'>(e).payload;
    return {
      action: e.event.type,
      summary: `Published video carried over from the old install: ${p.meta.title}`,
      details: {
        postId: p.postId,
        kind: p.kind,
        format: p.format,
        ref: p.ref,
        destinations: p.destinations,
        bundle: p.bundle,
      },
    };
  }),
  VideoPostRevised: always(async (_tx, e) => {
    const p = ev<'VideoPostRevised'>(e).payload;
    return {
      action: e.event.type,
      summary: `Video edited${p.rerender ? ' (rendering again)' : ''}: ${p.meta.title}`,
      details: { postId: p.postId, revision: p.revision, rerender: p.rerender },
    };
  }),
  VideoPostApproved: always(async (tx, e) => {
    const p = ev<'VideoPostApproved'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Video approved: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, ...(p.renderId ? { renderId: p.renderId } : {}) },
    };
  }),
  VideoPostScheduled: always(async (tx, e) => {
    const p = ev<'VideoPostScheduled'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    const what = {
      approved: 'scheduled',
      moved: 'moved',
      slipped: 'slipped to a later slot (not rendered in time)',
      reflow: 'moved to a slot of the new schedule',
      migrated: 'given its slot',
    }[p.reason];
    return {
      action: e.event.type,
      summary: `Video ${what}: ${post?.title ?? p.postId} (${p.mode === 'now' ? 'as soon as rendered' : p.slotAt})`,
      details: {
        postId: p.postId,
        slotAt: p.slotAt,
        mode: p.mode,
        destinations: p.destinations,
        reason: p.reason,
      },
    };
  }),
  VideoPostUnscheduled: always(async (tx, e) => {
    const p = ev<'VideoPostUnscheduled'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Video taken off the schedule: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, ...(p.reason ? { reason: p.reason } : {}) },
    };
  }),
  VideoPreviewRequested: always(async (tx, e) => {
    const p = ev<'VideoPreviewRequested'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Preview render requested: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, revision: p.revision },
    };
  }),
  VideoThumbnailChosen: always(async (tx, e) => {
    const p = ev<'VideoThumbnailChosen'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    const what = 'assetKey' in p.choice ? 'a generated picture' : 'the plain template';
    return {
      action: e.event.type,
      summary: `Video thumbnail set to ${what}: ${post?.title ?? p.postId}`,
      details: { postId: p.postId, assetKey: 'assetKey' in p.choice ? p.choice.assetKey : null },
    };
  }),
  VideoPostRejected: always(async (tx, e) => {
    const p = ev<'VideoPostRejected'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    return {
      action: e.event.type,
      summary: `Video rejected: ${post?.title ?? p.postId}`,
      details: { postId: p.postId },
    };
  }),
  VideoFileChecked: always(async (tx, e) => {
    const p = ev<'VideoFileChecked'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    const reasons = p.failed.map((f) => f.message).join('; ');
    return {
      action: e.event.type,
      summary: `Instagram file check: ${reasons || 'meets the Reels rules'} (${post?.title ?? p.postId})`,
      details: { postId: p.postId, renderId: p.renderId, passed: p.passed, outcome: p.outcome },
    };
  }),
  VideoRetryRequested: always(async (tx, e) => {
    const p = ev<'VideoRetryRequested'>(e).payload;
    const post = await one<{ title: string }>(tx, 'SELECT title FROM video_posts WHERE id=$1', [p.postId]);
    const what = {
      render: 'render tried again',
      upload: 'upload tried again',
      'resolve-locked': 'private upload marked as dealt with',
      rerender: p.network
        ? `rendered again and retried on ${p.network}`
        : 'render made again after a network rejected the file',
    }[p.what];
    return {
      action: e.event.type,
      summary: `Video ${what}: ${post?.title ?? p.postId}`,
      details: {
        postId: p.postId,
        what: p.what,
        ...(p.network ? { network: p.network } : {}),
        ...(p.revision ? { revision: p.revision } : {}),
      },
    };
  }),
  VideoUploadLockedPrivate: always(async (_tx, e) => {
    const p = ev<'VideoUploadLockedPrivate'>(e).payload;
    return {
      action: e.event.type,
      summary: 'YouTube kept an uploaded video private (API audit missing)',
      details: { postId: p.postId, videoId: p.videoId },
    };
  }),
  VideoSettingsChanged: always(async (_tx, e) => {
    const p = ev<'VideoSettingsChanged'>(e).payload;
    return { action: e.event.type, summary: 'Video settings changed', details: { change: p.change } };
  }),
  VideoTopicQueued: always(async (_tx, e) => {
    const p = ev<'VideoTopicQueued'>(e).payload;
    return {
      action: e.event.type,
      summary: `Video topic queued: ${p.title}`,
      details: { topicId: p.topicId },
    };
  }),
  SocialChannelConnected: always(async (_tx, e) => {
    const p = ev<'SocialChannelConnected'>(e).payload;
    return { action: e.event.type, summary: `Connected ${p.network}: ${p.accountName}` };
  }),
  SocialChannelDisconnected: always(async (_tx, e) => {
    const p = ev<'SocialChannelDisconnected'>(e).payload;
    return { action: e.event.type, summary: `Disconnected ${p.network}` };
  }),
  SuperAdminCreated: always(async (_tx, e) => {
    const p = ev<'SuperAdminCreated'>(e).payload;
    return { action: e.event.type, targetUserId: p.userId, summary: `Super admin ${p.email} created` };
  }),
  SuperAdminSignedIn: always(async (_tx, e) => {
    const p = ev<'SuperAdminSignedIn'>(e).payload;
    return { action: e.event.type, targetUserId: p.userId, summary: 'Signed in', meta: p.meta };
  }),
  PlatformBillingChanged: always(async (_tx, e) => {
    const p = ev<'PlatformBillingChanged'>(e).payload;
    return {
      action: e.event.type,
      summary:
        p.what === 'plan'
          ? `Edited the ${p.key ?? ''} plan: ${p.note}`
          : `Edited the billing settings: ${p.note}`,
      details: { before: p.before, after: p.after, note: p.note },
      meta: p.meta,
    };
  }),
  PlatformOrgViewed: always(async (tx, e) => {
    const p = ev<'PlatformOrgViewed'>(e).payload;
    return {
      action: e.event.type,
      orgId: p.orgId,
      summary: `Viewed ${await orgName(tx, p.orgId)}`,
      meta: p.meta,
    };
  }),
  // ---- security hardening (1.10.0): always audited, whoever caused them
  SecuritySettingChanged: always(async (_tx, e) => {
    const p = ev<'SecuritySettingChanged'>(e).payload;
    const name =
      p.key === 'requireSignedRunners' ? 'Only a signed Guildwise app' : 'Require two-factor login';
    return {
      action: e.event.type,
      summary: `${name} turned ${p.value ? 'on' : 'off'}${p.unlinked ? ` (${p.unlinked} unsigned computer(s) unlinked)` : ''}`,
      details: { key: p.key, value: p.value, ...(p.unlinked !== undefined ? { unlinked: p.unlinked } : {}) },
      meta: p.meta,
    };
  }),
  PlatformAiPlanCapacityChanged: always(async (_tx, e) => {
    const p = ev<'PlatformAiPlanCapacityChanged'>(e).payload;
    return {
      action: e.event.type,
      summary: `AI plan ${p.planId}: agents at once changed from ${p.before} to ${p.after}`,
      details: { planId: p.planId, before: p.before, after: p.after },
      meta: p.meta,
    };
  }),
  PlatformAnalyticsSettingChanged: always(async (_tx, e) => {
    const p = ev<'PlatformAnalyticsSettingChanged'>(e).payload;
    const summary =
      p.key === 'analyticsEnabled'
        ? `Google Analytics turned ${p.after ? 'on' : 'off'}`
        : p.after === null
          ? `Google Analytics Measurement ID cleared (was ${p.before})`
          : p.before === null
            ? `Google Analytics Measurement ID set to ${p.after}`
            : `Google Analytics Measurement ID changed from ${p.before} to ${p.after}`;
    return {
      action: e.event.type,
      summary,
      details: { key: p.key, before: p.before, after: p.after },
      meta: p.meta,
    };
  }),
  AnalyticsReportingChanged: always(async (_tx, e) => {
    const p = ev<'AnalyticsReportingChanged'>(e).payload;
    const text: Record<(typeof p.change)[number], string> = {
      propertyId: p.propertyId ? `property ID changed to ${p.propertyId}` : 'property ID changed',
      clientId: 'client ID changed',
      clientSecretReplaced: 'client secret replaced',
      connected: 'connected',
      disconnected: 'disconnected',
      reconnectNeeded: 'reconnect needed',
    };
    const words = p.change.map((c) => text[c]);
    return {
      action: e.event.type,
      summary: `Google Analytics reporting: ${words.join(', ')}${p.by === null ? ' (system change)' : ''}`,
      details: { change: p.change, ...(p.propertyId !== undefined ? { propertyId: p.propertyId } : {}) },
      meta: p.meta,
    };
  }),
  PlatformBlockAdded: always(async (_tx, e) => {
    const p = ev<'PlatformBlockAdded'>(e).payload;
    return {
      action: e.event.type,
      summary: `${p.kind === 'allow_domain' ? 'Allowed' : 'Blocked'} ${p.kind.replace('allow_', '')} ${p.value}`,
      details: { kind: p.kind, value: p.value, note: p.note },
      meta: p.meta,
    };
  }),
  PlatformBlockRemoved: always(async (_tx, e) => {
    const p = ev<'PlatformBlockRemoved'>(e).payload;
    return {
      action: e.event.type,
      summary: `Removed ${p.kind.replace('_', ' ')} ${p.value} from the block list`,
      details: { kind: p.kind, value: p.value },
      meta: p.meta,
    };
  }),
  SuperAdminSessionRejected: always(async (tx, e) => {
    const p = ev<'SuperAdminSessionRejected'>(e).payload;
    return {
      action: e.event.type,
      targetUserId: p.userId,
      summary: `Refused a super-admin session no sign-in created (${p.reason.replace('_', ' ')}) for ${await userName(tx, p.userId)}`,
      details: { reason: p.reason },
      meta: p.meta,
    };
  }),
  RenderWorkerAdded: always(async (_tx, e) => {
    const p = ev<'RenderWorkerAdded'>(e).payload;
    return {
      action: e.event.type,
      summary: `Render worker ${p.name} added`,
      details: { workerId: p.workerId },
    };
  }),
  RenderWorkerRevoked: always(async (_tx, e) => {
    const p = ev<'RenderWorkerRevoked'>(e).payload;
    return { action: e.event.type, summary: 'Render worker revoked', details: { workerId: p.workerId } };
  }),
};
