import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  DESK_PASSKEY_CHALLENGE_TTL_MS,
  DESK_PASSKEY_PROMPT_TIMEOUT_MS,
  type DeskPasskeyAssertion,
  type DeskPasskeyChallengeRequest,
  type DeskPasskeyChallengeResponse,
  deskApprovalPreimage,
  type MyApprovalPasskeysResponse,
  PASSKEY_BOUND_SUBKINDS,
  type ShipReleaseApproval,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { checkAssertion } from '../auth/webauthn-assertion.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { badRequest, conflict, forbidden, gone, HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { levelOf } from '../queries/desk.ts';
import { loadFacts } from '../release/facts.ts';
import { orgScope, userActor } from './common.ts';
import { passkeyRp, passkeyUserHandle } from './passkeys.ts';

/*
 * Passkey approval of a Desk item (GWP-259). A merge, an approval step or a release that C1 marks passkey-level is
 * approved only with a WebAuthn assertion over a challenge the server made for the exact version of the item. The server
 * verifies the assertion itself and spends the challenge; the transaction that approves compares the bound version with
 * the current one under the lock, so a push that lands in between is refused as stale.
 */

/** What a verified assertion proves: the version it was signed against, and who signed it. */
export interface PasskeyProof {
  challengeId: string;
  versionHash: string;
  versionLabel: string | null;
  versionInput: Record<string, unknown>;
  passkeyId: string;
  workstationId: string;
  signCount: number;
}

export interface PasskeyVersion {
  hash: string;
  label: string | null;
  input: Record<string, unknown>;
}

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** JSON with sorted keys, so the same facts always hash the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object')
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** Approving this item with this resolution needs a passkey bound to its version (the level is C1's, from the row). */
export function requiresPasskey(item: Row, resolution: string): boolean {
  return (
    resolution === 'approved' &&
    item.kind === 'approval' &&
    typeof item.subkind === 'string' &&
    PASSKEY_BOUND_SUBKINDS.has(item.subkind) &&
    levelOf(item).level === 'passkey'
  );
}

const shortSha = (sha: unknown): string | null => (typeof sha === 'string' && sha ? sha.slice(0, 7) : null);

const releaseBody = (r: ShipReleaseApproval) => ({
  version: r.version,
  components: [...r.components]
    .map((c) => ({ name: c.name, level: c.level }))
    .sort((a, b) => a.name.localeCompare(b.name)),
  notes: r.notes?.trim() || null,
});

/**
 * The version of an item as the server sees it now: what a passkey approval signs. A release needs the body the owner
 * chose (the version and components are part of what is approved).
 */
export async function passkeyVersionOf(
  db: Queryable,
  item: Row,
  release?: ShipReleaseApproval,
): Promise<PasskeyVersion> {
  let input: Record<string, unknown>;
  let label: string | null;
  if (item.subkind === 'large_merge') {
    const card = item.card_id ? await one(db, 'SELECT * FROM cards WHERE id=$1', [item.card_id]) : undefined;
    input = {
      v: 1,
      kind: 'large_merge',
      itemId: item.id,
      cardId: item.card_id ?? null,
      headSha: card?.head_sha ?? null,
      branch: card?.branch_name ?? null,
      base: card?.base_branch ?? null,
      action: card?.finalize_action ?? null,
    };
    label = shortSha(card?.head_sha);
  } else if (item.subkind === 'approval_step') {
    const card = item.card_id ? await one(db, 'SELECT * FROM cards WHERE id=$1', [item.card_id]) : undefined;
    const ap = (card?.approval ?? null) as { sha?: string; stageId?: string } | null;
    const sha = ap?.sha ?? card?.head_sha ?? null;
    input = {
      v: 1,
      kind: 'approval_step',
      itemId: item.id,
      cardId: item.card_id ?? null,
      stageId: ap?.stageId ?? null,
      sha,
    };
    label = shortSha(sha);
  } else if (item.subkind === 'ship_release') {
    const proposal = await one(
      db,
      `SELECT * FROM release_proposals WHERE desk_item_id=$1 AND state='proposed'`,
      [item.id],
    );
    if (!proposal) throw conflict('proposal_closed', 'this release proposal is no longer open');
    if (!release)
      throw badRequest('release_required', 'approving a release needs the version and the components');
    const stored = await loadFacts(db, proposal.repo_id);
    if (!stored?.facts || stored.state === 'failed')
      throw conflict(
        'facts_missing',
        'The repository has not been read yet. Refresh the proposal and try again.',
      );
    input = {
      v: 1,
      kind: 'ship_release',
      itemId: item.id,
      proposalId: proposal.id,
      repoId: proposal.repo_id,
      headSha: stored.facts.headSha,
      body: releaseBody(release),
    };
    label = shortSha(stored.facts.headSha);
  } else throw badRequest('not_passkey_level', 'this item is not approved with a passkey');
  return { hash: sha256Hex(canonicalJson(input)), label, input };
}

/**
 * What the Desk and the card page show for an item that is approved with a passkey: the version it would sign. Null for
 * any other item. A release shows no version here (it depends on the body the owner chooses).
 */
export async function passkeyApprovalOf(
  db: Queryable,
  item: Row | undefined,
): Promise<{ versionLabel: string | null } | null> {
  if (!item || item.status !== 'open' || !requiresPasskey(item, 'approved')) return null;
  if (item.subkind === 'ship_release') {
    const proposal = await one(db, 'SELECT repo_id FROM release_proposals WHERE desk_item_id=$1', [item.id]);
    const stored = proposal ? await loadFacts(db, proposal.repo_id) : null;
    return { versionLabel: shortSha(stored?.facts?.headSha) };
  }
  const v = await passkeyVersionOf(db, item).catch(() => null);
  return { versionLabel: v?.label ?? null };
}

/** The person's own passkeys that can approve a Desk item (on a workstation they own). */
export async function myApprovalPasskeys(db: Queryable, userId: string): Promise<MyApprovalPasskeysResponse> {
  const list = await rows(
    db,
    `SELECT p.id, p.name, p.workstation_id, p.created_at, w.name AS workstation_name
       FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.user_id=$1 AND w.user_id=$1 AND w.status='active' AND p.removed_at IS NULL
      ORDER BY p.created_at, p.id`,
    [userId],
  );
  return {
    passkeys: list.map((p) => ({
      id: p.id,
      name: p.name ?? null,
      workstationId: p.workstation_id,
      workstationName: p.workstation_name ?? null,
      createdAt: new Date(p.created_at).toISOString(),
    })),
  };
}

async function auditChecked(
  ctx: Ctx,
  userId: string,
  item: Row,
  p: {
    outcome: 'approved' | 'refused';
    reason?: string;
    versionHash?: string;
    versionLabel?: string | null;
    challengeId?: string;
    passkeyId?: string;
    workstationId?: string;
  },
): Promise<void> {
  await ctx.store
    .append([passkeyAuditEvent(userId, item, p)])
    .catch((err) => ctx.log.warn({ err }, 'passkey audit failed'));
}

function passkeyAuditEvent(
  userId: string,
  item: Row,
  p: {
    outcome: 'approved' | 'refused';
    reason?: string;
    versionHash?: string;
    versionLabel?: string | null;
    challengeId?: string;
    passkeyId?: string;
    workstationId?: string;
  },
): AppendInput {
  return {
    streamId: streamId.desk(item.id),
    event: {
      type: 'DeskPasskeyApprovalChecked',
      payload: {
        orgId: item.org_id,
        deskItemId: item.id,
        userId,
        outcome: p.outcome,
        ...(p.reason ? { reason: p.reason.slice(0, 80) } : {}),
        ...(p.versionHash ? { versionHash: p.versionHash } : {}),
        ...(p.versionLabel ? { versionLabel: p.versionLabel } : {}),
        ...(p.challengeId ? { challengeId: p.challengeId } : {}),
        ...(p.passkeyId ? { passkeyId: p.passkeyId } : {}),
        ...(p.workstationId ? { workstationId: p.workstationId } : {}),
      },
    },
    actor: userActor(userId),
    scope: orgScope(item.org_id),
  };
}

/** Records a refusal of a passkey approval (the item, the person and why); never throws. */
export const auditPasskeyRefusal = (
  ctx: Ctx,
  userId: string,
  item: Row,
  reason: string,
  proof?: PasskeyProof,
): Promise<void> =>
  auditChecked(ctx, userId, item, {
    outcome: 'refused',
    reason,
    ...(proof
      ? {
          versionHash: proof.versionHash,
          versionLabel: proof.versionLabel,
          challengeId: proof.challengeId,
          passkeyId: proof.passkeyId,
          workstationId: proof.workstationId,
        }
      : {}),
  });

/** The events of an approved passkey approval: the audit record and the new sign count. Append with the approval. */
export function passkeyApprovedEvents(userId: string, item: Row, proof: PasskeyProof): AppendInput[] {
  return [
    passkeyAuditEvent(userId, item, {
      outcome: 'approved',
      versionHash: proof.versionHash,
      versionLabel: proof.versionLabel,
      challengeId: proof.challengeId,
      passkeyId: proof.passkeyId,
      workstationId: proof.workstationId,
    }),
    ...(proof.signCount > 0
      ? [
          {
            streamId: streamId.workstation(proof.workstationId),
            event: {
              type: 'WorkstationPasskeyUsed' as const,
              payload: {
                workstationId: proof.workstationId,
                passkeyId: proof.passkeyId,
                signCount: proof.signCount,
              },
            },
            actor: userActor(userId),
            scope: { orgId: null, projectId: null, audience: 'user', userId } as const,
          } satisfies AppendInput,
        ]
      : []),
  ];
}

/** Makes the challenge for approving this item: bound to its version now, single use, three minutes. */
export async function issueDeskPasskeyChallenge(
  ctx: Ctx,
  user: AuthSession['user'],
  item: Row,
  mayAct: boolean,
  body: DeskPasskeyChallengeRequest,
): Promise<DeskPasskeyChallengeResponse> {
  if (item.status !== 'open') throw conflict('already_resolved', `this item is already ${item.status}`);
  if (!mayAct) throw forbidden('only the card owner (or any manager, per the decision policy) can do this');
  if (!requiresPasskey(item, 'approved'))
    throw badRequest('not_passkey_level', 'this item is not approved with a passkey');
  const mine = await myApprovalPasskeys(ctx.pool, user.id);
  if (mine.passkeys.length === 0)
    throw conflict('no_passkey', 'you have no approval passkey yet', { hasPasskey: false });
  const version = await passkeyVersionOf(ctx.pool, item, body.release);
  const credentials = await rows(
    ctx.pool,
    `SELECT p.credential_id FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.user_id=$1 AND w.user_id=$1 AND w.status='active' AND p.removed_at IS NULL ORDER BY p.created_at, p.id`,
    [user.id],
  );
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + DESK_PASSKEY_CHALLENGE_TTL_MS);
  const id = randomUUID();
  const nonce = randomBytes(18).toString('base64url');
  const challenge = createHash('sha256')
    .update(
      deskApprovalPreimage({
        userId: user.id,
        itemId: item.id,
        kind: item.subkind,
        versionHash: version.hash,
        nonce,
        expiresAt: expiresAt.toISOString(),
      }),
      'utf8',
    )
    .digest('base64url');
  await exec(
    ctx.pool,
    `UPDATE desk_passkey_challenges SET used_at=$3, used_reason='superseded'
      WHERE desk_item_id=$1 AND user_id=$2 AND used_at IS NULL`,
    [item.id, user.id, now],
  );
  await exec(
    ctx.pool,
    `INSERT INTO desk_passkey_challenges
       (id, org_id, user_id, desk_item_id, subkind, version_hash, version_label, version_input, nonce, challenge, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      id,
      item.org_id,
      user.id,
      item.id,
      item.subkind,
      version.hash,
      version.label,
      JSON.stringify(version.input),
      nonce,
      challenge,
      now,
      expiresAt,
    ],
  );
  return {
    challengeId: id,
    challenge,
    rpId: passkeyRp(ctx).rpId,
    allowCredentials: credentials.map((c) => c.credential_id),
    timeoutMs: DESK_PASSKEY_PROMPT_TIMEOUT_MS,
    expiresAt: expiresAt.toISOString(),
    versionHash: version.hash,
    versionLabel: version.label,
  };
}

/**
 * Checks a signed assertion for this item and person and spends its challenge. Every refusal is audited (the item, the
 * person and the reason) and thrown as a 4xx; nothing is approved here.
 */
export async function verifyDeskPasskeyAssertion(
  ctx: Ctx,
  user: AuthSession['user'],
  item: Row,
  a: DeskPasskeyAssertion,
): Promise<PasskeyProof> {
  const refuse = async (reason: string, err: HttpError, challengeId?: string): Promise<never> => {
    await auditChecked(ctx, user.id, item, {
      outcome: 'refused',
      reason,
      challengeId: challengeId ?? a.challengeId,
    });
    throw err;
  };
  const ch = await one(ctx.pool, 'SELECT * FROM desk_passkey_challenges WHERE id=$1', [a.challengeId]);
  if (!ch) return refuse('no_challenge', badRequest('passkey_invalid', 'this passkey prompt is not known'));
  if (ch.user_id !== user.id)
    return refuse('wrong_user', new HttpError(403, 'passkey_wrong_user', 'this passkey prompt is not yours'));
  if (ch.desk_item_id !== item.id)
    return refuse(
      'wrong_item',
      conflict('passkey_wrong_item', 'this passkey prompt was made for another item'),
    );
  const now = ctx.clock.now();
  const spent = await exec(
    ctx.pool,
    `UPDATE desk_passkey_challenges SET used_at=$2, used_reason='submitted'
      WHERE id=$1 AND used_at IS NULL AND expires_at > $2`,
    [ch.id, now],
  );
  if (spent === 0) {
    if (ch.used_at === null)
      return refuse('expired', gone('passkey_challenge_expired', 'this passkey prompt expired: try again'));
    return refuse(
      'replayed',
      conflict('passkey_challenge_used', 'this passkey prompt was already used: try again'),
    );
  }
  const pk = await one(
    ctx.pool,
    `SELECT p.*, w.user_id AS ws_user, w.status AS ws_status
       FROM workstation_passkeys p JOIN workstations w ON w.id = p.workstation_id
      WHERE p.credential_id=$1 AND p.removed_at IS NULL`,
    [a.credentialId],
  );
  if (!pk || pk.ws_status !== 'active')
    return refuse('unknown_passkey', new HttpError(403, 'passkey_unknown', 'this passkey is not known'));
  if (pk.user_id !== user.id || pk.ws_user !== user.id)
    return refuse('not_your_passkey', new HttpError(403, 'passkey_not_yours', 'this passkey is not yours'));
  if (
    a.userHandle !== undefined &&
    a.userHandle !== Buffer.from(passkeyUserHandle(user.id, pk.workstation_id)).toString('base64url')
  )
    return refuse('not_your_passkey', new HttpError(403, 'passkey_not_yours', 'this passkey is not yours'));
  const rp = passkeyRp(ctx);
  const res = checkAssertion({
    spki: pk.public_key,
    alg: pk.alg,
    rpId: rp.rpId,
    origin: rp.origin,
    challenge: ch.challenge,
    storedSignCount: Number(pk.sign_count),
    authenticatorData: a.authenticatorData,
    clientDataJSON: a.clientDataJSON,
    signature: a.signature,
  });
  if (!res.ok)
    return refuse(res.reason, badRequest('passkey_invalid', 'the passkey could not approve this'), ch.id);
  return {
    challengeId: ch.id,
    versionHash: ch.version_hash,
    versionLabel: ch.version_label ?? null,
    versionInput: ch.version_input as Record<string, unknown>,
    passkeyId: pk.id,
    workstationId: pk.workstation_id,
    signCount: res.signCount,
  };
}

/**
 * Under the lock of the item: approving needs the proof, and the version it was signed against must still be the item's
 * version. A missing proof is 403 `passkey_required` (never a password or code); a changed version is 409 `approval_stale`.
 */
export async function assertBoundVersion(
  db: Queryable,
  item: Row,
  proof: PasskeyProof | undefined,
  release?: ShipReleaseApproval,
): Promise<void> {
  if (!proof) {
    // an item that cannot be approved at all (a closed proposal, facts not read) says so before it asks for the passkey
    const current = await passkeyVersionOf(db, item, release);
    throw new HttpError(403, 'passkey_required', 'approving this needs your passkey', {
      versionLabel: current.label,
    });
  }
  if (item.subkind === 'ship_release' && release) {
    const bound = (proof.versionInput as { body?: unknown }).body;
    if (canonicalJson(bound) !== canonicalJson(releaseBody(release)))
      throw conflict('passkey_wrong_version', 'the passkey was signed for another version of this release');
  }
  const current = await passkeyVersionOf(db, item, release);
  if (current.hash !== proof.versionHash)
    throw conflict(
      'approval_stale',
      `This changed after you opened it, so nothing was approved. Look at version ${current.label ?? 'now'} and approve again.`,
      { versionLabel: current.label },
    );
}

/** Spent and expired challenges older than a day go (a housekeeping pass). */
export async function sweepDeskPasskeyChallenges(ctx: Ctx): Promise<number> {
  const r = await ctx.pool.query(`DELETE FROM desk_passkey_challenges WHERE expires_at < $1`, [
    new Date(ctx.clock.now().getTime() - 24 * 3600_000),
  ]);
  return r.rowCount ?? 0;
}

/** The refusal reason an effect error is audited under. */
export const refusalReasonOf = (err: unknown): string | null =>
  err instanceof HttpError
    ? err.code === 'approval_stale'
      ? 'stale'
      : err.code === 'passkey_wrong_version'
        ? 'wrong_version'
        : err.code === 'passkey_required'
          ? 'passkey_required'
          : `refused:${err.code}`.slice(0, 80)
    : null;
