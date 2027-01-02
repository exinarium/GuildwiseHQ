import { randomUUID } from 'node:crypto';
import { RELEASE_SIGNATURE_SUBKIND, type Recipe, streamId } from '@aom/shared';
import { projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { APPEND_LOCK_ID, type Tx } from '../db/tx.ts';
import { loadRecipeRow } from '../delivery/recipes.ts';
import { signatureFor, targetSigning } from '../delivery/signing-gate.ts';

/**
 * The Desk item "Sign release <version> for <target> on your Mac": one open item per (release, target) while the runner
 * of that release is packaged for the target and carries no valid signature. `reconcileSignatureItem` computes what the
 * facts ask for and opens or closes the item to match, so every call site is one line and calling it twice changes nothing.
 * It runs inside the caller's transaction after the append lock is taken, so the check and the append are one step and two
 * concurrent callers cannot both open an item.
 */

export const signatureSubjectKey = (targetId: string, releaseId: string) =>
  `${RELEASE_SIGNATURE_SUBKIND}:${targetId}:${releaseId}`;

interface Wanted {
  t: Row;
  ship: Row;
  a: Row;
  keyId: string;
}

const ALIVE_SHIP = `('committed','tagged','published')`;

/** The item this (release, target) should have right now, or null when none. */
async function wantedItem(ctx: Ctx, tx: Tx, releaseId: string, targetId: string): Promise<Wanted | null> {
  const t = await one(tx, 'SELECT * FROM deploy_targets WHERE id=$1 AND removed_at IS NULL', [targetId]);
  const s = targetSigning(t);
  if (!t || !s?.required) return null;
  const ship = await one(tx, `SELECT * FROM release_ships WHERE id=$1 AND status IN ${ALIVE_SHIP}`, [
    releaseId,
  ]);
  if (!ship || ship.project_id !== t.project_id) return null;
  const a = await one(tx, 'SELECT * FROM release_artefacts WHERE release_id=$1 AND target_id=$2', [
    releaseId,
    targetId,
  ]);
  if (!a) return null;
  // a newer packaging for the same target supersedes this one: the Owner signs what will deploy
  const newer = await one(
    tx,
    `SELECT 1 FROM release_artefacts r JOIN release_ships rs ON rs.id = r.release_id
      WHERE r.target_id=$1 AND r.release_id <> $2 AND r.prepared_at > $3 AND rs.status IN ${ALIVE_SHIP}`,
    [targetId, releaseId, a.prepared_at],
  );
  if (newer) return null;
  if (await signatureFor(tx, releaseId, targetId, s.keyId, a.artefact_sha256)) return null;
  if (s.autoSign === true) {
    // the packaging workstation was asked to sign: the Owner is asked only when no live sign request exists
    // (none queued, failed, or expired unanswered)
    const sign = await one(
      tx,
      `SELECT status, expires_at FROM runner_commands
        WHERE type='release.sign' AND payload->>'releaseId'=$1 AND payload->>'targetId'=$2
          AND payload->>'artefactSha256'=$3
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [releaseId, targetId, a.artefact_sha256],
    );
    const live =
      !!sign &&
      (sign.status === 'pending' || sign.status === 'sent') &&
      (!sign.expires_at || new Date(sign.expires_at).getTime() > ctx.clock.now().getTime());
    if (live) return null;
  }
  return { t, ship, a, keyId: s.keyId };
}

/** The first environment of the approved recipe that deploys to the target, or undefined. */
async function envOfTarget(tx: Tx, t: Row): Promise<string | undefined> {
  const r = await loadRecipeRow(tx, t.project_id);
  const recipe = (r?.approved_parsed ?? r?.parsed ?? null) as Recipe | null;
  const name = String(t.name).toLowerCase();
  return recipe?.environments.find((e) => (e.targets ?? []).some((n) => n.toLowerCase() === name))?.name;
}

async function resolveItem(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  resolution: 'acknowledged' | 'dismissed',
  byUserId?: string,
): Promise<void> {
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(item.id),
        event: {
          type: 'DeskItemResolved',
          payload: {
            deskItemId: item.id,
            resolution,
            by: byUserId ? { kind: 'user', userId: byUserId } : { kind: 'system' },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(item.org_id, item.project_id),
      },
    ],
    { tx },
  );
}

async function createItem(ctx: Ctx, tx: Tx, w: Wanted): Promise<void> {
  const deskItemId = randomUUID();
  const env = await envOfTarget(tx, w.t);
  const commit = String(w.ship.tag_sha ?? w.ship.merge_sha ?? w.ship.commit_sha ?? '');
  const targetName = String(w.t.name);
  const version = String(w.ship.version);
  await ctx.store.append(
    [
      {
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: RELEASE_SIGNATURE_SUBKIND,
            title: `Sign release ${version} for ${targetName} on your Mac`.slice(0, 280),
            body:
              `The Guildwise app of release ${version} is packaged for ${targetName}, and it deploys only with your signature. ` +
              `Open the release sheet, download manifest.json, sign it with \`minisign -S -s <your key> -m manifest.json\`, ` +
              `then upload the .minisig. ${targetName} trusts key ${w.keyId}.`,
            options: [],
            blocking: false,
            pinned: true,
            projectId: w.t.project_id,
            affectedCardIds: [],
            askedBy: { kind: 'system' },
            subjectKey: signatureSubjectKey(w.t.id, w.ship.id),
            data: {
              releaseId: w.ship.id,
              targetId: w.t.id,
              version,
              targetName,
              ...(env ? { env } : {}),
              ...(commit ? { commit } : {}),
            },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(w.t.org_id, w.t.project_id),
      },
    ],
    { tx },
  );
}

/**
 * Opens or closes the one Desk item of (release, target) so it matches the facts. Call it inside the append transaction,
 * after the event that may have changed the facts. `signedBy` is the user whose upload closed it, when there is one.
 */
export async function reconcileSignatureItem(
  ctx: Ctx,
  tx: Tx,
  releaseId: string,
  targetId: string,
  signedBy?: string,
): Promise<void> {
  // the check and the append are one step: two callers cannot both see "no open item"
  await tx.query('SELECT pg_advisory_xact_lock($1)', [APPEND_LOCK_ID]);
  const want = await wantedItem(ctx, tx, releaseId, targetId);
  const key = signatureSubjectKey(targetId, releaseId);
  const open = await one(
    tx,
    `SELECT id, org_id, project_id FROM desk_items WHERE subject_key=$1 AND status='open'`,
    [key],
  );
  if (want && !open) await createItem(ctx, tx, want);
  if (!want && open) {
    const signed = await one(tx, 'SELECT 1 FROM release_signatures WHERE release_id=$1 AND target_id=$2', [
      releaseId,
      targetId,
    ]);
    await resolveItem(ctx, tx, open, signed ? 'acknowledged' : 'dismissed', signed ? signedBy : undefined);
  }
  if (want) await closeOthersOfTarget(ctx, tx, targetId, releaseId);
}

/** A newer release packaged for the target replaces the older releases' open items. */
async function closeOthersOfTarget(ctx: Ctx, tx: Tx, targetId: string, keepReleaseId: string): Promise<void> {
  const keep = signatureSubjectKey(targetId, keepReleaseId);
  const others = await rows(
    tx,
    `SELECT id, org_id, project_id FROM desk_items
      WHERE subject_key LIKE $1 AND subject_key <> $2 AND status='open'`,
    [`${RELEASE_SIGNATURE_SUBKIND}:${targetId}:%`, keep],
  );
  for (const o of others) await resolveItem(ctx, tx, o, 'dismissed');
}

/** Every open item of a target is checked again (a key change, signing turned off, the target removed). */
export async function reconcileTargetItems(ctx: Ctx, tx: Tx, targetId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [APPEND_LOCK_ID]);
  const open = await rows(
    tx,
    `SELECT subject_key FROM desk_items WHERE subject_key LIKE $1 AND status='open'`,
    [`${RELEASE_SIGNATURE_SUBKIND}:${targetId}:%`],
  );
  for (const o of open)
    await reconcileSignatureItem(ctx, tx, String(o.subject_key).split(':')[2] as string, targetId);
}

/** Every open item of a release is checked again (the release failed or was dropped). */
export async function reconcileReleaseItems(ctx: Ctx, tx: Tx, releaseId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [APPEND_LOCK_ID]);
  const open = await rows(
    tx,
    `SELECT subject_key FROM desk_items WHERE subject_key LIKE $1 AND status='open'`,
    [`${RELEASE_SIGNATURE_SUBKIND}:%:${releaseId}`],
  );
  for (const o of open)
    await reconcileSignatureItem(ctx, tx, releaseId, String(o.subject_key).split(':')[1] as string);
}
