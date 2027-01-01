import { randomUUID } from 'node:crypto';
import {
  type Actor,
  canUnlinkWorkstation,
  DEFAULT_DISK_STOP_GB,
  DEFAULT_DISK_WARN_GB,
  GIB,
  OFFICE_ONLY_CAPABILITY,
  type OfficeReason,
  type PairingLinkRefusal,
  roundDiskGb,
  type ShiftLimitSetting,
  type SignedReleaseProof,
  streamId,
  validateDiskLimitsGb,
  type WorkstationMode,
  type WorkstationModelOverride,
  type WorkstationUnlinkedBy,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { ceoBindEvents, ceoHomeLostEvents } from '../ceo/provision.ts';
import type { Ctx } from '../context.ts';
import { generatePairingCode, normalizePairingCode, randomToken, sha256Hex } from '../crypto.ts';
import { exec, one, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { computerRemovedEvents } from '../delivery/computer-removed.ts';
import { placesOfComputer } from '../delivery/environments.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { newWorkstationMail } from '../mail/security-notices.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { dropStaleDiskLimitCommands, runnerAppliesDiskLimits } from '../runner-gateway/disk-limits.ts';
import {
  dropStaleShiftLimitCommands,
  effectiveShiftLimit,
  runnerAppliesShiftLimit,
  shiftLimitSourceFor,
} from '../runner-gateway/shift-limit.ts';
import { pairingRelease } from '../runner-gateway/signed-sweep.ts';
import { cardMessage, orgScope, runnerActor, SYSTEM_ACTOR, userActor, userScope } from './common.ts';
import { devopsHireEvents as devopsHireEventsNew, settleSwitchItemsOn } from './devops.ts';
import { devopsRetireEvents, failDevopsRequestEvents } from './devops-retire.ts';
import { sendQuietly } from './platform-settings.ts';
import { setupOffersFor } from './setup-offers.ts';
import { ownedOrgIds, servingEvent } from './workstation-serving.ts';
import { deliver, existingRepoCloneEvents } from './workstation-setup.ts';

const CODE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_CODES = 3;
const MAX_CODE_ATTEMPTS = 5;

export async function createPairingCode(
  ctx: Ctx,
  user: AuthSession['user'],
  opts: { ttlMs?: number; supersedeIds?: string[]; groupId?: string; tx?: Tx } = {},
) {
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + (opts.ttlMs ?? CODE_TTL_MS));
  const code = generatePairingCode();
  const make = async (tx: Tx) => {
    // A wizard that starts over retires its earlier unused codes first, so they do not count against the limit.
    if (opts.supersedeIds?.length)
      await exec(
        tx,
        `UPDATE pairing_codes SET expires_at = $2 WHERE id = ANY($1::uuid[]) AND used_at IS NULL`,
        [opts.supersedeIds, now],
      );
    const active = await one(
      tx,
      // link tokens (256 bits) cannot be guessed; the limit is against guessing codes
      `SELECT count(*)::int AS n FROM pairing_codes
        WHERE user_id=$1 AND kind='code' AND used_at IS NULL AND expires_at > $2 AND attempts < $3`,
      [user.id, now, MAX_CODE_ATTEMPTS],
    );
    if (Number(active?.n) >= MAX_ACTIVE_CODES) {
      throw new HttpError(
        429,
        'too_many_codes',
        'too many active pairing codes; use or wait for one to expire',
      );
    }
    const row = await one(
      tx,
      `INSERT INTO pairing_codes (user_id, code_hash, expires_at, created_at, kind, group_id)
       VALUES ($1,$2,$3,$4,'code',$5) RETURNING id`,
      [user.id, sha256Hex(normalizePairingCode(code)), expiresAt, now, opts.groupId ?? null],
    );
    return String(row?.id);
  };
  const id = opts.tx ? await make(opts.tx) : await withAppendTx(ctx.pool, make);
  return { id, code, expiresAt: expiresAt.toISOString() };
}

export class PairingError extends HttpError {
  constructor(message = 'invalid or expired pairing code') {
    super(401, 'invalid_pairing_code', message);
  }
}

/** A desktop download link's token that does not pair: `used`, `expired` or `unknown` (never echoes the token). */
export class PairingLinkError extends HttpError {
  constructor(readonly reason: PairingLinkRefusal) {
    super(
      401,
      'pairing_link_refused',
      reason === 'used'
        ? 'this download link was already used'
        : reason === 'expired'
          ? 'this download link is older than 30 minutes'
          : 'this download link is not known',
      { reason },
    );
  }
}

/** Office mode is accepted only from a Windows runner (the only platform where the Linux feature can be missing). */
export const isOfficePairing = (input: { mode?: WorkstationMode | undefined; platform: string }): boolean =>
  input.mode === 'office' && input.platform.startsWith('win32');

/** A hello makes the workstation office only when it announces `office-only` from a Windows runner. */
export const officeFromHello = (msg: {
  capabilities?: readonly string[] | undefined;
  platform: string;
}): boolean => (msg.capabilities ?? []).includes(OFFICE_ONLY_CAPABILITY) && msg.platform.startsWith('win32');

export async function pairRunner(
  ctx: Ctx,
  input: {
    /** A typed code, or `linkToken` (a desktop download link): exactly one. */
    code?: string | undefined;
    linkToken?: string | undefined;
    name: string;
    platform: string;
    hostname: string;
    runnerVersion: string;
    /** The signed-release proof (R18-U, R27): required while "Only signed runners" is on. */
    release?: SignedReleaseProof | undefined;
    /** Server-internal pairing of a simulation organization's simulated workstation. */
    simulationOrgId?: string;
    /** The workstation this runner is paired as now, proven by its token (UAT 1.10.0 finding 5). */
    previous?: { workstationId: string; runnerToken: string } | undefined;
    /** The person's explicit yes to a new workstation although `previous` could not be re-linked. */
    newWorkstation?: boolean | undefined;
    /** Office work only (native Windows, no Linux feature); honoured only for a Windows runner. */
    mode?: WorkstationMode | undefined;
    officeReason?: OfficeReason | undefined;
  },
  meta: { ip?: string | undefined } = {},
) {
  const byLink = typeof input.linkToken === 'string';
  if (byLink === (typeof input.code === 'string'))
    throw new HttpError(400, 'bad_request', 'send either a pairing code or a download link token');
  // Refused with 403 `signed_runner_required` before the code is spent, while "Only signed runners" is on (R21).
  const release = await pairingRelease(ctx, input);
  const office = isOfficePairing(input);
  const now = ctx.clock.now();
  const runnerToken = `aomr_${randomToken(32)}`;
  let workstationId: string = randomUUID();
  let relinked = false;
  let ownerId: string | undefined;
  let queuedClones = false;
  const hash = byLink
    ? sha256Hex(input.linkToken as string)
    : sha256Hex(normalizePairingCode(input.code as string));
  // The attempt counter is bumped in its own committed statement so a failure cannot roll it back. A link token sent as
  // a code, or the reverse, never matches.
  const bumped = await one(
    ctx.pool,
    `UPDATE pairing_codes SET attempts = attempts + 1 WHERE code_hash=$1 AND kind=$2 RETURNING id, attempts`,
    [hash, byLink ? 'link' : 'code'],
  );
  if (!bumped) throw byLink ? new PairingLinkError('unknown') : new PairingError();
  await withAppendTx(ctx.pool, async (tx) => {
    const c = await one(
      tx,
      `SELECT id, user_id, expires_at, used_at, attempts, group_id FROM pairing_codes WHERE id=$1 FOR UPDATE`,
      [bumped.id],
    );
    if (byLink) {
      if (!c) throw new PairingLinkError('unknown');
      if (c.used_at) throw new PairingLinkError('used');
      if (new Date(c.expires_at) <= now) throw new PairingLinkError('expired');
      if (c.attempts > MAX_CODE_ATTEMPTS) throw new PairingLinkError('used');
    } else if (!c || c.used_at || new Date(c.expires_at) <= now || c.attempts > MAX_CODE_ATTEMPTS)
      throw new PairingError();
    ownerId = c.user_id as string;
    // One download pairs one computer once: the link and its fallback code share a group; the other stops working.
    if (c.group_id)
      await exec(
        tx,
        `UPDATE pairing_codes SET expires_at=$3 WHERE group_id=$1 AND id<>$2 AND used_at IS NULL AND expires_at > $3`,
        [c.group_id, c.id, now],
      );
    if (input.previous && !input.newWorkstation && !input.simulationOrgId) {
      const prev = await relinkTarget(tx, input.previous, c.user_id as string);
      workstationId = prev.id;
      relinked = true;
      await exec(tx, 'UPDATE pairing_codes SET used_at=$2, workstation_id=$3 WHERE id=$1', [
        c.id,
        now,
        prev.id,
      ]);
      // the same workstation, a fresh token: nothing is hired, retired, reset or moved
      await exec(tx, 'DELETE FROM runner_token_rotations WHERE workstation_id=$1', [prev.id]);
      await ctx.store.append(
        [
          {
            streamId: streamId.workstation(prev.id),
            event: {
              type: 'WorkstationTokenRotated',
              payload: { workstationId: prev.id, tokenHash: sha256Hex(runnerToken) },
            },
            actor: SYSTEM_ACTOR,
            scope: userScope(c.user_id),
          },
        ],
        { tx },
      );
      // card 22: a re-linked workstation also gets the clones it is missing (organizations it works for already)
      const clones = await existingRepoCloneEvents(tx, prev.id, c.user_id as string);
      if (clones.length) {
        await ctx.store.append(clones, { tx });
        queuedClones = true;
      }
      return;
    }
    await exec(tx, 'UPDATE pairing_codes SET used_at=$2, workstation_id=$3 WHERE id=$1', [
      c.id,
      now,
      workstationId,
    ]);
    // R9 (audit F4): a new real workstation works only for the organizations its user owns right now; any other
    // organization needs the user's explicit yes later ("Works for", accept, or a hire of their own).
    const serves = input.simulationOrgId ? [] : await ownedOrgIds(tx, c.user_id);
    const serving = serves.map((orgId) =>
      servingEvent({ workstationId, orgId, serving: true, by: c.user_id, reason: 'owner_org' }, c.user_id),
    );
    // Every workstation gets its own DevOps engineer, hired in the same append (docs/ARCHITECTURE.md section 16.2):
    // one per organization the user belongs to (owner decision 15) that the workstation works for (R9).
    // Office work only: no DevOps engineer (it could never run there without a shell).
    const devopsHires = office
      ? []
      : await devopsHireEventsNew(
          tx,
          c.user_id,
          workstationId,
          input.simulationOrgId,
          input.simulationOrgId ? undefined : serves,
        );
    // The CEO of an organization this user owns, with no home yet, lives on their first workstation.
    const ceoBinds = await ceoBindEvents(tx, c.user_id, workstationId, input.simulationOrgId);
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: {
            type: 'WorkstationPaired',
            payload: {
              workstationId,
              userId: c.user_id,
              name: input.name,
              platform: input.platform,
              hostname: input.hostname,
              runnerVersion: input.runnerVersion,
              tokenHash: sha256Hex(runnerToken),
              ...(input.simulationOrgId ? { simulationOrgId: input.simulationOrgId } : {}),
              ...(release ? { release } : {}),
              ...(office
                ? {
                    mode: 'office' as const,
                    ...(input.officeReason ? { officeReason: input.officeReason } : {}),
                  }
                : {}),
            },
          },
          actor: SYSTEM_ACTOR,
          scope: userScope(c.user_id),
        },
        ...serving,
        ...devopsHires,
        ...ceoBinds,
      ],
      { tx },
    );
    // card 22: the repositories of the projects this workstation works for that were added before it paired get their
    // `repo.clone` now (the projections above ran in this transaction, so the workstation and its serving rows exist).
    if (!input.simulationOrgId && !office) {
      const clones = await existingRepoCloneEvents(tx, workstationId, c.user_id as string, { serves });
      if (clones.length) {
        await ctx.store.append(clones, { tx });
        queuedClones = true;
      }
    }
  });
  // Release-readiness O3: a new real workstation (not a re-link, not a simulated one) mails the account's owner. After
  // the commit and never awaited: a slow or failing mail relay never delays or fails the pairing; a failure is logged.
  if (!relinked && !input.simulationOrgId && ownerId)
    void mailNewWorkstation(ctx, ownerId, input, now, meta.ip).catch((err) =>
      ctx.log.warn({ err, workstationId }, 'new-workstation mail was not sent'),
    );
  if (queuedClones) deliver(ctx, [workstationId]);
  // easy-runner-setup: the names the installer's one screen shows; a failure here never fails the pairing
  const setupOffers = input.simulationOrgId
    ? undefined
    : await setupOffersFor(ctx.pool, workstationId).catch((err) => {
        ctx.log.warn({ err }, 'setup offers not built');
        return undefined;
      });
  return {
    workstationId,
    runnerToken,
    ...(setupOffers ? { setupOffers } : {}),
    ...(relinked ? { relinked: true } : {}),
  };
}

async function mailNewWorkstation(
  ctx: Ctx,
  userId: string,
  ws: { name: string; platform: string; hostname: string },
  when: Date,
  ip: string | undefined,
): Promise<void> {
  const u = await one(ctx.pool, `SELECT email, display_name FROM users WHERE id=$1 AND status='active'`, [
    userId,
  ]);
  if (!u) return;
  await sendQuietly(ctx, {
    ...newWorkstationMail({
      to: u.email,
      name: u.display_name,
      workstation: ws,
      when,
      ip: ip ?? null,
      origin: ctx.config.publicOrigin,
    }),
    kind: 'security.new-workstation',
  });
}

/**
 * The workstation a re-run of the installer may re-link (UAT 1.10.0 finding 5): the runner proves it holds that
 * workstation's current token, the workstation is still linked, and the pairing code belongs to the same account. Anything
 * else is 409 `relink_refused` (the transaction rolls back, so the code is not spent) and the installer asks the person
 * before it makes a new workstation. Whether the account differs is only said to a runner that proved the token, so a
 * code alone never learns anything about another account's workstation, and a link for one account can never take over
 * another account's workstation (or its organizations' DevOps engineer).
 */
async function relinkTarget(
  tx: Tx,
  previous: { workstationId: string; runnerToken: string },
  codeUserId: string,
): Promise<{ id: string; name: string }> {
  const ws = await one(
    tx,
    'SELECT id, user_id, status, token_hash, name FROM workstations WHERE id=$1 FOR UPDATE',
    [previous.workstationId],
  );
  const tokenHash = sha256Hex(previous.runnerToken);
  const pending = ws
    ? await one(tx, 'SELECT 1 AS ok FROM runner_token_rotations WHERE workstation_id=$1 AND token_hash=$2', [
        ws.id,
        tokenHash,
      ])
    : undefined;
  const proven = !!ws && ws.status === 'active' && (ws.token_hash === tokenHash || !!pending);
  if (!proven)
    throw conflict(
      'relink_refused',
      'The computer this one was linked as is no longer linked to this account, so this link would add a NEW computer (with its own DevOps engineer, every switch off).',
      { reason: 'gone' },
    );
  if (ws.user_id !== codeUserId)
    throw conflict(
      'relink_refused',
      `This link belongs to a different account than "${ws.name}", the computer this one is linked as. Using it adds a NEW computer for that account; "${ws.name}" stops working on this computer.`,
      { reason: 'other_account', workstationName: ws.name },
    );
  return { id: ws.id as string, name: ws.name as string };
}

export async function renameWorkstation(ctx: Ctx, user: AuthSession['user'], id: string, name: string) {
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(tx, `SELECT user_id FROM workstations WHERE id=$1 AND status='active'`, [id]);
    if (!ws || ws.user_id !== user.id) throw notFound('computer not found');
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(id),
          event: { type: 'WorkstationRenamed', payload: { workstationId: id, name } },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
}

/**
 * The workstation's owner sets how many shifts it runs at once: a number, unlimited, or null (the runner's own value,
 * backlog #76). Event sourced; applied at once to the live connection (the dispatcher reads it there) and sent to a runner
 * that announced it can apply it, which keeps it across restarts. The platform ceiling still applies.
 */
export async function setShiftLimit(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  limit: ShiftLimitSetting,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(tx, `SELECT user_id FROM workstations WHERE id=$1 AND status='active'`, [id]);
    if (!ws || ws.user_id !== user.id) throw notFound('computer not found');
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(id),
          event: {
            type: 'WorkstationShiftLimitSet',
            payload: { workstationId: id, limit, changedBy: user.id },
          },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
  const conn = ctx.services.runners.get(id);
  if (!conn) return;
  conn.maxShifts = effectiveShiftLimit(ctx, limit, conn.reportedMaxShifts);
  conn.limitSource = shiftLimitSourceFor(ctx, limit);
  conn.limitChangedAt = ctx.clock.now();
  await dropStaleShiftLimitCommands(ctx.pool, id);
  if (await runnerAppliesShiftLimit(ctx.pool, id)) {
    await enqueueRunnerCommand(ctx.pool, id, 'shifts.limit', {
      shiftLimit: limit,
      maxConcurrentShifts: conn.maxShifts,
      source: conn.limitSource,
    });
    void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
  }
  // A raised limit may let waiting cards start now.
  ctx.services.dispatcher.trigger();
}

/**
 * The owner's low-disk limits (GB, rounded to half a GB; null: not chosen). The effective pair (a chosen value or the
 * default for each) must pass `validateDiskLimitsGb`, else a 400 with a plain message. A runner with `disk-guard:1` gets
 * the new limits at once (`disk.limits`); it applies them without a restart.
 */
export async function setDiskLimits(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  limits: { warnGb: number | null; stopGb: number | null },
): Promise<void> {
  const warnGb = limits.warnGb === null ? null : roundDiskGb(limits.warnGb);
  const stopGb = limits.stopGb === null ? null : roundDiskGb(limits.stopGb);
  const problem = validateDiskLimitsGb(warnGb ?? DEFAULT_DISK_WARN_GB, stopGb ?? DEFAULT_DISK_STOP_GB);
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(tx, `SELECT user_id FROM workstations WHERE id=$1 AND status='active'`, [id]);
    if (!ws || ws.user_id !== user.id) throw notFound('computer not found');
    if (problem) throw badRequest('invalid_disk_limits', problem);
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(id),
          event: {
            type: 'WorkstationDiskLimitsSet',
            payload: { workstationId: id, warnGb, stopGb, changedBy: user.id },
          },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
  if (!ctx.services.runners.get(id)) return;
  await dropStaleDiskLimitCommands(ctx.pool, id);
  if (await runnerAppliesDiskLimits(ctx.pool, id)) {
    await enqueueRunnerCommand(ctx.pool, id, 'disk.limits', {
      warnBytes: warnGb === null ? null : Math.round(warnGb * GIB),
      stopBytes: stopGb === null ? null : Math.round(stopGb * GIB),
    });
    void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
  }
}

/**
 * Unpair (the web app's word for unlinking): owner or admin. The workstation is marked unlinked and its runner token
 * is revoked (no connection is accepted any more, a pending rotated token is dropped); claims held on it are
 * released, its shifts stop, and DevOps requests that were waiting for it fail with the reason. The gateway closes
 * the socket (4403, "workstation unpaired"), which the runner turns into a clean exit with a message.
 */
export async function unlinkWorkstation(ctx: Ctx, user: AuthSession['user'], id: string) {
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(tx, 'SELECT user_id, status FROM workstations WHERE id=$1', [id]);
    if (!ws || !canUnlinkWorkstation(user, ws.user_id)) throw notFound('computer not found');
    if (ws.status === 'unlinked') throw conflict('already_unlinked', 'computer is already unlinked');
    await unlinkWorkstationIn(ctx, tx, user.id, id, ws.user_id, ws.user_id === user.id ? 'owner' : 'admin');
  });
}

/** What unpairing would leave without a computer (read-only; the same permission as unpairing). */
export async function unlinkImpact(ctx: Ctx, user: AuthSession['user'], id: string) {
  const ws = await one(ctx.pool, 'SELECT user_id, status FROM workstations WHERE id=$1', [id]);
  if (!ws || !canUnlinkWorkstation(user, ws.user_id)) throw notFound('computer not found');
  return placesOfComputer(ctx.pool, id);
}

/** The unlink itself, inside the caller's transaction (also used when an administrator deactivates a user). */
export async function unlinkWorkstationIn(
  ctx: Ctx,
  tx: Tx,
  actorUserId: string,
  id: string,
  wsOwnerId: string,
  by: WorkstationUnlinkedBy,
  /** Who the events name (default: the acting user); the signed-runner sweep at boot acts as the system. */
  actor: Actor = userActor(actorUserId),
): Promise<void> {
  const ws = { user_id: wsOwnerId };
  const user = { id: actorUserId };
  {
    const events: AppendInput[] = [
      {
        streamId: streamId.workstation(id),
        event: { type: 'WorkstationUnlinked', payload: { workstationId: id, by } },
        actor,
        scope: userScope(ws.user_id),
      },
    ];
    const claimed = await rows(
      tx,
      `SELECT c.id, c.org_id, c.project_id, c.claim_id, c.claimed_by_agent_id, c.claim_shift_id
         FROM cards c WHERE c.claim_workstation_id=$1 AND c.claim_id IS NOT NULL`,
      [id],
    );
    for (const c of claimed) {
      events.push({
        streamId: streamId.card(c.id),
        event: {
          type: 'ClaimReleased',
          payload: {
            cardId: c.id,
            claimId: c.claim_id,
            agentId: c.claimed_by_agent_id,
            reason: 'workstation_unlinked',
          },
        },
        actor,
        scope: { orgId: c.org_id, projectId: c.project_id, audience: 'project' },
      });
      events.push(cardMessage(c, { kind: 'system' }, 'system', 'Claim released: the computer was unlinked.'));
    }
    // End shifts that were still open on this workstation.
    const open = await rows(
      tx,
      `SELECT id, org_id, agent_id, card_id, started_at FROM shifts WHERE workstation_id=$1 AND status <> 'ended'`,
      [id],
    );
    for (const s of open) {
      events.push({
        streamId: streamId.shift(s.id),
        event: {
          type: 'ShiftEnded',
          payload: {
            shiftId: s.id,
            agentId: s.agent_id,
            cardId: s.card_id ?? undefined,
            outcome: 'lost',
            durationMs: 0,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            guardViolations: [],
          },
        },
        actor: runnerActor(id),
        scope: orgScope(s.org_id),
      });
    }
    // DevOps requests that were queued or in progress for this workstation can never run: fail them with the reason.
    const wsName = (await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [id]))?.name;
    const why =
      by === 'signed_required'
        ? `The computer${wsName ? ` "${wsName}"` : ''} was unpaired because it runs an unsigned or outdated Guildwise app, so this request cannot run. Reinstall the Guildwise app with this server's setup and ask once more.`
        : by === 'uninstall'
          ? `The computer${wsName ? ` "${wsName}"` : ''} left Guildwise when its Guildwise app was uninstalled, so this request cannot run. Pair a computer and ask once more.`
          : `The computer${wsName ? ` "${wsName}"` : ''} was unpaired${by === 'admin' ? ' by a platform administrator' : ''}, so this request cannot run. Pair the machine again and ask once more.`;
    const requests = await rows(
      tx,
      `SELECT id, org_id, thread_id, approval FROM devops_requests
        WHERE workstation_id=$1 AND status IN ('queued','running','needs_approval') ORDER BY created_at`,
      [id],
    );
    events.push(
      ...failDevopsRequestEvents(requests, why, 'The computer was unpaired; the request failed.', {
        keepSwitchItems: true,
      }),
    );
    // The DevOps engineers of this workstation go with it, in the same append (history is kept: a soft retire).
    const devops = await rows(
      tx,
      `SELECT id, org_id, name, workstation_id FROM agents
        WHERE workstation_id=$1 AND is_devops AND status='active' ORDER BY hired_at, id FOR UPDATE`,
      [id],
    );
    events.push(
      ...(await devopsRetireEvents(tx, {
        agents: devops,
        reason: 'workstation_unpaired',
        actor,
        by: user.id,
        skip: {
          cardIds: new Set(claimed.map((c) => c.id as string)),
          shiftIds: new Set(open.map((s) => s.id as string)),
          requestIds: new Set(requests.map((r) => r.id as string)),
        },
        keepSwitchItems: true,
      })),
    );
    // The places this computer deployed keep pointing at it for the record; they are marked so the Owner chooses another one.
    events.push(...(await computerRemovedEvents(tx, { workstationId: id, now: ctx.clock.now() })));
    // A CEO whose home this was moves to the Owner's only other serving computer, else it has no home (said as removed).
    events.push(...(await ceoHomeLostEvents(tx, ctx, id, actor)));
    await ctx.store.append(events, { tx });
    // every request of the workstation failed above: its switch items close through the one leave rule
    await settleSwitchItemsOn(
      ctx,
      tx,
      id,
      { userId: user.id },
      'The computer was unpaired; the request failed.',
    );
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error='computer unpaired' WHERE workstation_id=$1 AND status IN ('pending','sent')`,
      [id],
    );
    // A pending rotated token must not let the runner back in.
    await exec(tx, 'DELETE FROM runner_token_rotations WHERE workstation_id=$1', [id]);
  }
}

/**
 * The runner's hello is authoritative after pairing: `office-only` in its capabilities makes the workstation office only;
 * a hello without it (setup was rerun with the Linux feature) makes it full again and hires its DevOps engineers.
 * Returns the mode now in force.
 */
export async function syncWorkstationMode(
  ctx: Pick<Ctx, 'pool' | 'store'>,
  workstationId: string,
  office: boolean,
): Promise<WorkstationMode | null> {
  return withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(
      tx,
      `SELECT user_id, mode, simulation_org_id FROM workstations WHERE id=$1 AND status='active' FOR UPDATE`,
      [workstationId],
    );
    if (!ws) return null;
    const want: WorkstationMode = office ? 'office' : 'full';
    if (ws.mode === want) return want;
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: { type: 'WorkstationModeChanged', payload: { workstationId, mode: want } },
          actor: SYSTEM_ACTOR,
          scope: userScope(ws.user_id),
        },
      ],
      { tx },
    );
    if (want === 'full') {
      // the projection ran in this transaction: the workstation is full now, so its DevOps engineers can be hired
      const serves = ws.simulation_org_id
        ? undefined
        : (
            await rows<{ org_id: string }>(
              tx,
              'SELECT org_id FROM workstation_org_serving WHERE workstation_id=$1 AND serving',
              [workstationId],
            )
          ).map((s) => s.org_id);
      const hires = await devopsHireEventsNew(
        tx,
        ws.user_id,
        workstationId,
        ws.simulation_org_id ?? undefined,
        serves,
      );
      if (hires.length) await ctx.store.append(hires, { tx });
    }
    return want;
  });
}

/** The backend ids this workstation reports for Claude Code (`runtimes[claude-code].backends`). */
function reportedBackendIds(runtimes: unknown): string[] {
  const list = Array.isArray(runtimes)
    ? (runtimes as Array<{ id?: string; backends?: Array<{ id?: string }> }>)
    : [];
  return (list.find((r) => r?.id === 'claude-code')?.backends ?? []).map((b) => String(b?.id ?? ''));
}

/**
 * The workstation's owner runs every agent of this workstation on one backend and model, or turns that off (null). Agents
 * are never written: their own models come back when it is off. The next shift of each agent picks it up.
 */
export async function setModelOverride(
  ctx: Ctx,
  user: AuthSession['user'],
  id: string,
  override: WorkstationModelOverride | null,
  opts: { allowUnreported?: boolean } = {},
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(
      tx,
      `SELECT user_id, mode, runtimes FROM workstations WHERE id=$1 AND status='active'`,
      [id],
    );
    if (!ws || ws.user_id !== user.id) throw notFound('computer not found');
    if (override) {
      if (ws.mode === 'office')
        throw new HttpError(
          400,
          'office_mode',
          'this computer does office work only and cannot run Claude Code',
        );
      if (!opts.allowUnreported && !reportedBackendIds(ws.runtimes).includes(override.backend))
        throw new HttpError(400, 'backend_not_set_up', `${override.backend} is not set up on this computer`);
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(id),
          event: {
            type: 'WorkstationModelOverrideSet',
            payload: { workstationId: id, override, changedBy: user.id, source: 'settings' },
          },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
  ctx.services.dispatcher.trigger();
}

/**
 * The person at the workstation chose a non-Claude backend in the installer (`workstation.override.local`). Applied only
 * when no switch is set yet, so a later choice in Settings always wins; a request id already applied is ignored.
 */
export async function applyLocalModelOverride(
  ctx: Ctx,
  workstationId: string,
  msg: { override: WorkstationModelOverride; requestId: string },
): Promise<boolean> {
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const ws = await one(
      tx,
      `SELECT user_id, mode, model_override FROM workstations WHERE id=$1 AND status='active' FOR UPDATE`,
      [workstationId],
    );
    if (!ws || ws.mode === 'office' || ws.model_override) return false;
    const seen = await one(
      tx,
      `SELECT 1 FROM events WHERE stream_id=$1 AND type='WorkstationModelOverrideSet' AND payload->>'requestId'=$2 LIMIT 1`,
      [streamId.workstation(workstationId), msg.requestId],
    );
    if (seen) return false;
    await ctx.store.append(
      [
        {
          streamId: streamId.workstation(workstationId),
          event: {
            type: 'WorkstationModelOverrideSet',
            payload: {
              workstationId,
              override: msg.override,
              changedBy: ws.user_id as string,
              source: 'installer',
              requestId: msg.requestId,
            },
          },
          actor: { kind: 'runner', id: workstationId },
          scope: userScope(ws.user_id as string),
        },
      ],
      { tx },
    );
    return true;
  });
  if (changed) ctx.services.dispatcher.trigger();
  return changed;
}
