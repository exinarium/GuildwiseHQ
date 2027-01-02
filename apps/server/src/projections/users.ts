import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

const insertUser = (
  tx: Parameters<Projector>[0],
  u: { userId: string; email: string; displayName: string; passwordHash: string; role?: string },
  at: Date,
  kind: 'user' | 'super_admin' = 'user',
  verified = true,
) =>
  exec(
    tx,
    `INSERT INTO users (id, email, display_name, password_hash, legacy_role, kind, status, created_at, email_verified_at)
     VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8)`,
    [u.userId, u.email, u.displayName, u.passwordHash, u.role ?? null, kind, at, verified ? at : null],
  );

export const userProjectors: Record<string, Projector> = {
  UserGitExpertModeSet: async (tx, e) => {
    const p = (e.event as EventOf<'UserGitExpertModeSet'>).payload;
    await exec(tx, 'UPDATE users SET git_expert=$2 WHERE id=$1', [p.userId, p.enabled]);
  },
  UserTourStateChanged: async (tx, e) => {
    const p = (e.event as EventOf<'UserTourStateChanged'>).payload;
    await exec(tx, 'UPDATE users SET tour_status=$2, tour_step=$3 WHERE id=$1', [p.userId, p.status, p.step]);
  },
  UserWhatsNewSeen: async (tx, e) => {
    const p = (e.event as EventOf<'UserWhatsNewSeen'>).payload;
    await exec(
      tx,
      `UPDATE users SET whats_new_seen = ARRAY(SELECT DISTINCT x FROM unnest(whats_new_seen || $2::text[]) x ORDER BY x)
        WHERE id=$1`,
      [p.userId, p.entryIds],
    );
  },
  UserSetupStartSeen: async (tx, e) => {
    const p = (e.event as EventOf<'UserSetupStartSeen'>).payload;
    await exec(tx, 'UPDATE users SET setup_start_seen_at = COALESCE(setup_start_seen_at, $2) WHERE id=$1', [
      p.userId,
      e.createdAt,
    ]);
  },
  UserSetupChecklistChanged: async (tx, e) => {
    const p = (e.event as EventOf<'UserSetupChecklistChanged'>).payload;
    await exec(tx, 'UPDATE users SET setup_checklist_dismissed=$2 WHERE id=$1', [p.userId, p.dismissed]);
  },
  UserAvatarSet: async (tx, e) => {
    const p = (e.event as EventOf<'UserAvatarSet'>).payload;
    await exec(
      tx,
      `UPDATE users SET avatar_kind=$2, avatar_seed=$3, avatar_style=$4, avatar_image_id=$5 WHERE id=$1`,
      [
        p.userId,
        p.kind === 'none' ? null : p.kind,
        p.kind === 'cartoon' ? (p.seed ?? null) : null,
        p.kind === 'cartoon' ? (p.style ?? 'notionists') : null,
        p.kind === 'image' ? (p.imageId ?? null) : null,
      ],
    );
  },
  UserBootstrapped: async (tx, e) => {
    const p = (e.event as EventOf<'UserBootstrapped'>).payload;
    await insertUser(tx, p, e.createdAt);
  },
  UserInvited: async (tx, e) => {
    const p = (e.event as EventOf<'UserInvited'>).payload;
    await exec(
      tx,
      `INSERT INTO invitations (id, email, role, token_hash, invited_by, status, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,'pending',$6,$7)`,
      [p.invitationId, p.email, p.role, p.tokenHash, p.invitedBy, p.expiresAt, e.createdAt],
    );
  },
  InvitationResent: async (tx, e) => {
    const p = (e.event as EventOf<'InvitationResent'>).payload;
    await exec(tx, 'UPDATE invitations SET token_hash=$2, expires_at=$3 WHERE id=$1', [
      p.invitationId,
      p.tokenHash,
      p.expiresAt,
    ]);
  },
  InvitationRevoked: async (tx, e) => {
    const p = (e.event as EventOf<'InvitationRevoked'>).payload;
    await exec(tx, `UPDATE invitations SET status='revoked' WHERE id=$1`, [p.invitationId]);
  },
  /** An account created by accepting a new-organization or organization-member invitation. */
  UserRegistered: async (tx, e) => {
    const p = (e.event as EventOf<'UserRegistered'>).payload;
    await insertUser(tx, p, e.createdAt, 'user', p.unverified !== true);
  },
  UserEmailVerified: async (tx, e) => {
    const p = (e.event as EventOf<'UserEmailVerified'>).payload;
    await exec(tx, 'UPDATE users SET email_verified_at = COALESCE(email_verified_at, $2) WHERE id=$1', [
      p.userId,
      e.createdAt,
    ]);
  },
  SuperAdminCreated: async (tx, e) => {
    const p = (e.event as EventOf<'SuperAdminCreated'>).payload;
    await insertUser(tx, p, e.createdAt, 'super_admin');
  },
  OrgInvitationCreated: async (tx, e) => {
    const p = (e.event as EventOf<'OrgInvitationCreated'>).payload;
    await exec(
      tx,
      `INSERT INTO invitations (id, email, role, token_hash, invited_by, status, expires_at, created_at, kind, org_id,
         org_role, proposed_org_name, org_terms, project_ids)
       VALUES ($1,$2,NULL,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        p.invitationId,
        p.email,
        p.tokenHash,
        p.invitedBy,
        p.expiresAt,
        e.createdAt,
        p.kind,
        p.orgId ?? null,
        p.orgRole,
        p.proposedOrgName ?? null,
        p.orgTerms ? JSON.stringify(p.orgTerms) : null,
        p.projectIds,
      ],
    );
  },
  OrgInvitationAccepted: async (tx, e) => {
    const p = (e.event as EventOf<'OrgInvitationAccepted'>).payload;
    await exec(
      tx,
      `UPDATE invitations SET status='accepted', accepted_at=$2, accepted_user_id=$3 WHERE id=$1`,
      [p.invitationId, e.createdAt, p.userId],
    );
  },
  TwoFactorEnabled: async (tx, e) => {
    const p = (e.event as EventOf<'TwoFactorEnabled'>).payload;
    await exec(tx, 'UPDATE users SET two_factor_enabled=true WHERE id=$1', [p.userId]);
  },
  TwoFactorDisabled: async (tx, e) => {
    const p = (e.event as EventOf<'TwoFactorDisabled'>).payload;
    await exec(tx, 'UPDATE users SET two_factor_enabled=false WHERE id=$1', [p.userId]);
  },
  InvitationAccepted: async (tx, e) => {
    const p = (e.event as EventOf<'InvitationAccepted'>).payload;
    await insertUser(tx, p, e.createdAt);
    await exec(
      tx,
      `UPDATE invitations SET status='accepted', accepted_at=$2, accepted_user_id=$3 WHERE id=$1`,
      [p.invitationId, e.createdAt, p.userId],
    );
  },
  UserRoleChanged: async (tx, e) => {
    const p = (e.event as EventOf<'UserRoleChanged'>).payload;
    await exec(tx, 'UPDATE users SET legacy_role=$2 WHERE id=$1', [p.userId, p.role]);
  },
  SignupAbandoned: async (tx, e) => {
    const p = (e.event as EventOf<'SignupAbandoned'>).payload;
    // Only ever an empty sign-up (the command checks): the organization, its single membership and the account go.
    await exec(tx, 'DELETE FROM org_members WHERE org_id=$1', [p.orgId]);
    // The built-in CEO the sign-up created goes with the organization (nothing else was ever hired).
    await exec(tx, 'DELETE FROM ceo_wakes WHERE org_id=$1', [p.orgId]);
    await exec(tx, 'DELETE FROM ceo_wake_counts WHERE org_id=$1', [p.orgId]);
    await exec(tx, 'DELETE FROM ceo_settings WHERE org_id=$1', [p.orgId]);
    await exec(tx, 'DELETE FROM agents WHERE org_id=$1 AND is_builtin', [p.orgId]);
    await exec(tx, 'DELETE FROM organizations WHERE id=$1', [p.orgId]);
    // The audit log is kept forever: its rows only lose the link to the account (target_user_id has no FK and stays).
    await exec(tx, 'UPDATE platform_audit_log SET actor_user_id=NULL WHERE actor_user_id=$1', [p.userId]);
    await exec(tx, 'DELETE FROM users WHERE id=$1', [p.userId]);
  },
  UserDeactivated: async (tx, e) => {
    const p = (e.event as EventOf<'UserDeactivated'>).payload;
    await exec(tx, `UPDATE users SET status='deactivated', deactivated_at=$2 WHERE id=$1`, [
      p.userId,
      e.createdAt,
    ]);
    // Their own agents stop with them: parked until the account is back (or the owner re-homes them). Agents of
    // shared projects were already handed to the project owners by the member removals that precede this event.
    await exec(
      tx,
      `UPDATE agents SET status='needs_rehome', workstation_id=NULL
        WHERE manager_user_id=$1 AND status='active' AND NOT is_devops`,
      [p.userId],
    );
  },
  UserReactivated: async (tx, e) => {
    const p = (e.event as EventOf<'UserReactivated'>).payload;
    await exec(tx, `UPDATE users SET status='active', deactivated_at=NULL WHERE id=$1`, [p.userId]);
  },
  PasswordChanged: async (tx, e) => {
    const p = (e.event as EventOf<'PasswordChanged'>).payload;
    await exec(tx, 'UPDATE users SET password_hash=$2, must_change_password=false WHERE id=$1', [
      p.userId,
      p.passwordHash,
    ]);
  },
  MemberPasswordReset: async (tx, e) => {
    const p = (e.event as EventOf<'MemberPasswordReset'>).payload;
    await exec(tx, 'UPDATE users SET password_hash=$2, must_change_password=true WHERE id=$1', [
      p.userId,
      p.passwordHash,
    ]);
  },
  // R4: one row per sign-in. The per-request super-admin check, the new-device check, the account-lock exemption and
  // the Security page read it. `session_ref` is auth_sessions.id (the token's hash), never the token.
  SessionStarted: async (tx, e) => {
    const p = (e.event as EventOf<'SessionStarted'>).payload;
    await exec(
      tx,
      `INSERT INTO sign_ins (seq, at, user_id, session_ref, method, ip, user_agent, ua_family, new_device)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (seq) DO NOTHING`,
      [
        e.seq.toString(),
        e.createdAt,
        p.userId,
        p.sessionRef,
        p.method,
        p.meta?.ip ?? null,
        p.meta?.userAgent ?? null,
        p.uaFamily ?? null,
        p.newDevice,
      ],
    );
  },
};
