import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';
import { refreshProjectAccess } from './sharing.ts';

/** No real password hash can equal this marker, so the operator user can never sign in by password. */
export const OPERATOR_PASSWORD_MARKER = '!operator-no-login';

export const operatorEmail = (keyId: string) => `key-${keyId}@operators.invalid`;

export const apiKeyProjectors: Record<string, Projector> = {
  /** The key's operator user: an org Member with project access per `cardAccess` (only the key row itself is saved). */
  OrgApiKeyCreated: async (tx, e) => {
    const p = (e.event as EventOf<'OrgApiKeyCreated'>).payload;
    await exec(
      tx,
      `INSERT INTO users (id, email, display_name, password_hash, legacy_role, kind, status, created_at, email_verified_at)
       VALUES ($1,$2,$3,$4,NULL,'operator','active',$5,$5)`,
      [
        p.operatorUserId,
        operatorEmail(p.keyId),
        `${p.name} (API key)`,
        OPERATOR_PASSWORD_MARKER,
        e.createdAt,
      ],
    );
    await exec(
      tx,
      `INSERT INTO org_members (org_id, user_id, role, status, invited_by, joined_at)
       VALUES ($1,$2,'member','active',$3,$4)`,
      [p.orgId, p.operatorUserId, p.by, e.createdAt],
    );
    for (const projectId of p.projectIds) {
      await exec(
        tx,
        `INSERT INTO project_members (project_id, user_id, role, status, invited_by, invited_at, joined_at, direct, org_grant)
         VALUES ($1,$2,$3,'active',$4,$5,$5,true,false)
         ON CONFLICT (project_id, user_id) DO NOTHING`,
        [projectId, p.operatorUserId, p.cardAccess === 'all' ? 'owner' : 'manager', p.by, e.createdAt],
      );
      await refreshProjectAccess(tx, projectId, p.operatorUserId, e.createdAt);
    }
  },
  /** Revoking stops the operator user too; it keeps its name so history still reads correctly. */
  OrgApiKeyRevoked: async (tx, e) => {
    const p = (e.event as EventOf<'OrgApiKeyRevoked'>).payload;
    await exec(tx, `UPDATE users SET status='deactivated', deactivated_at=$2 WHERE id=$1`, [
      p.operatorUserId,
      e.createdAt,
    ]);
  },
};
