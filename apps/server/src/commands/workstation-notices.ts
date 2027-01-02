import { createHash, randomUUID } from 'node:crypto';
import {
  CEILING_SECTION,
  ceilingPageUrl,
  DESK_SUBKIND,
  DISK_USAGE_LABEL,
  type DiskStatusPayload,
  formatDiskGb,
  localCommandOk,
  McpServerInfoSchema,
  mcpSignInInstruction,
  type RunnerCliInfo,
  runnerCommandText,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { accountUsageNotices, type ClaudeRuntimeReport } from './claude-account-notices.ts';
import { orgScope, SYSTEM_ACTOR } from './common.ts';

/**
 * Notices a workstation raises about itself (a desk alert for its owner, cleared by the system when the problem is
 * gone): the Claude login expired, a granted plugin MCP server needs a sign-in. One open notice per (key, organization);
 * `key` lives in the item's `data`. A notice is raised once (and e-mailed once) and closed when the condition clears.
 */

export interface WsRef {
  id: string;
  userId: string;
}

interface Mail {
  subject: string;
  text: string;
}

export interface Notice {
  key: string;
  subkind: string;
  title: string;
  body: string;
  /** Organizations the notice goes to (those whose agents or projects use the workstation). */
  orgIds: string[];
  /** Mail the workstation's owner when a notice is created. */
  mail?: Mail;
  /** Cards that wait on it (their card page shows the notice). */
  affectedCardIds?: string[];
  /** Extra fields for the item's `data` (easy-runner-setup: `command`, the copy-paste command). */
  data?: Record<string, unknown>;
}

/** Organizations that have an active agent on the workstation. */
export async function agentOrgs(tx: Tx, workstationId: string): Promise<string[]> {
  const r = await rows<{ org_id: string }>(
    tx,
    `SELECT DISTINCT org_id FROM agents WHERE workstation_id=$1 AND status='active'`,
    [workstationId],
  );
  return r.map((x) => x.org_id);
}

/**
 * Raises `wanted` notices that are not open yet; closes the open ones of `subkind` + `keyPrefix` not in `wanted`. An open
 * notice whose wording no longer matches (a project's account or fallback changed, so "paused" became "runs on the main
 * account") is closed and replaced by a new one, without a second mail.
 *
 * `keepOwnerClosed` (runner-authority-fixes T6): keys whose notice a person closed stay closed while they are still
 * wanted (the same held item still waits); a different key still raises its own notice.
 */
export async function reconcile(
  ctx: Ctx,
  tx: Tx,
  ws: WsRef,
  subkind: string,
  keyPrefix: string,
  wanted: Notice[],
  keepOwnerClosed: string[] = [],
): Promise<Mail[]> {
  const open = await rows<{ id: string; org_id: string; key: string; title: string; body: string }>(
    tx,
    `SELECT id, org_id, data->>'key' AS key, title, body FROM desk_items
      WHERE subkind=$1 AND status='open' AND addressee_user_id=$2 AND starts_with(data->>'key', $3)`,
    [subkind, ws.userId, keyPrefix],
  );
  const ownerClosed = new Set(
    keepOwnerClosed.length === 0
      ? []
      : (
          await rows<{ org_id: string; key: string }>(
            tx,
            `SELECT org_id, data->>'key' AS key FROM desk_items
              WHERE subkind=$1 AND addressee_user_id=$2 AND data->>'key' = ANY($3::text[])
                AND status <> 'open' AND answered_by IS NOT NULL`,
            [subkind, ws.userId, keepOwnerClosed],
          )
        ).map((r) => `${r.key}|${r.org_id}`),
  );
  const events: AppendInput[] = [];
  const mails: Mail[] = [];
  const wantedKeys = new Set<string>();
  const replaced = new Set<string>();
  for (const n of wanted) {
    for (const orgId of n.orgIds) {
      wantedKeys.add(`${n.key}|${orgId}`);
      const current = open.filter((o) => o.key === n.key && o.org_id === orgId);
      const fresh = current.some((o) => o.title === n.title && o.body === n.body);
      if (fresh) continue;
      // closed by its owner while the same item still waits: not raised again with a new id
      if (current.length === 0 && ownerClosed.has(`${n.key}|${orgId}`)) continue;
      const stale = current.length > 0;
      for (const o of current) replaced.add(o.id);
      const deskItemId = randomUUID();
      events.push({
        streamId: streamId.desk(deskItemId),
        event: {
          type: 'DeskItemCreated',
          payload: {
            deskItemId,
            kind: 'alert',
            subkind: n.subkind,
            title: n.title,
            body: n.body,
            options: [],
            blocking: false,
            pinned: false,
            affectedCardIds: n.affectedCardIds ?? [],
            askedBy: { kind: 'system' },
            addresseeUserId: ws.userId,
            data: { ...(n.data ?? {}), key: n.key, workstationId: ws.id },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(orgId),
      });
      if (!stale && n.mail && !mails.includes(n.mail)) mails.push(n.mail);
    }
  }
  for (const o of open) {
    if (wantedKeys.has(`${o.key}|${o.org_id}`) && !replaced.has(o.id)) continue;
    events.push({
      streamId: streamId.desk(o.id),
      event: {
        type: 'DeskItemResolved',
        payload: {
          deskItemId: o.id,
          resolution: 'acknowledged',
          note: replaced.has(o.id)
            ? 'Replaced by an up-to-date notice.'
            : 'Fixed: this no longer needs attention.',
          by: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(o.org_id),
    });
  }
  if (events.length > 0) await ctx.store.append(events, { tx });
  return mails;
}

export async function sendMails(ctx: Ctx, ws: WsRef, mails: Mail[]): Promise<void> {
  if (mails.length === 0) return;
  const user = await one<{ email: string }>(ctx.pool, 'SELECT email FROM users WHERE id=$1', [ws.userId]);
  if (!user) return;
  for (const m of mails) {
    try {
      await ctx.mailer.send({ to: user.email, subject: m.subject, text: m.text, kind: 'workstation.notice' });
    } catch {
      // a mail that cannot be sent never stops the report: the notice is on the desk
    }
  }
}

export const claudeAuthText = (workstation: string): { title: string; body: string } => ({
  title: `Claude login expired on ${workstation}`,
  body: `Your team cannot work on ${workstation} until Claude Code is signed in again. On that computer run \`claude\` and then \`/login\` (or \`claude setup-token\` and save the token in the Guildwise app's settings, which does not expire the same way). Work waiting for ${workstation} is paused, not failed, and resumes by itself once the login works.`,
});

/** After a runtimes report or hello: raise or clear the "Claude login expired" notice of the workstation. */
export async function syncClaudeAuthNotice(
  ctx: Ctx,
  ws: WsRef,
  runtimes: Array<{ id: string; auth?: string | undefined }>,
): Promise<void> {
  const w = await one<{ name: string; model_override: unknown }>(
    ctx.pool,
    'SELECT name, model_override FROM workstations WHERE id=$1',
    [ws.id],
  );
  if (!w) return;
  // While every agent runs on another backend (GWP-462) no shift needs the Claude sign-in: no false alarm, close it.
  const expired = !w.model_override && runtimes.some((r) => r.id === 'claude-code' && r.auth === 'expired');
  const text = claudeAuthText(w.name);
  const key = `claude_auth:${ws.id}`;
  const mails = await withAppendTx(ctx.pool, async (tx) =>
    reconcile(
      ctx,
      tx,
      ws,
      DESK_SUBKIND.claudeAuthExpired,
      key,
      expired
        ? [
            {
              key,
              subkind: DESK_SUBKIND.claudeAuthExpired,
              ...text,
              orgIds: await agentOrgs(tx, ws.id),
              mail: { subject: text.title, text: `${text.body}\n` },
            },
          ]
        : [],
    ),
  );
  await sendMails(ctx, ws, mails);
}

export const claudeUsageText = (workstation: string, resumes: string): { title: string; body: string } => ({
  title: `Claude usage limit reached on ${workstation}`,
  body: `The Claude subscription on ${workstation} has hit its usage limit; work resumes at ${resumes}. Work waiting for ${workstation} is paused, not failed: cards stay in the queue without penalty and the project continues by itself once the limit resets. Nothing needs doing.`,
});

/** Formats a reset time for a notice when the runner sent none of its own: UTC. */
const utcLabel = (iso: string): string => `${new Date(iso).toISOString().slice(11, 16)} UTC`;

/**
 * After a runtimes report or hello: raise or clear the "Claude usage limit reached" notice of the workstation (backlog #73).
 * One notice per workstation and organization, mailed once, closed when the runtime is no longer limited.
 */
export async function syncClaudeUsageNotice(
  ctx: Ctx,
  ws: WsRef,
  runtimes: ClaudeRuntimeReport[],
): Promise<void> {
  const now = ctx.clock.now();
  const lim = runtimes.find(
    (r) =>
      r.id === 'claude-code' &&
      r.usage === 'limited' &&
      r.limitedUntil &&
      new Date(r.limitedUntil).getTime() > now.getTime(),
  );
  const w = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  if (!w) return;
  const key = `claude_usage:${ws.id}`;
  const mails = await withAppendTx(ctx.pool, async (tx) => {
    const orgs = await agentOrgs(tx, ws.id);
    const text = lim?.limitedUntil
      ? claudeUsageText(w.name, lim.limitedLabel ?? utcLabel(lim.limitedUntil))
      : undefined;
    // The main account's notice (as before), plus one per limited project account (docs/design/claude-accounts.md 2.5).
    const wanted: Notice[] = text
      ? [
          {
            key,
            subkind: DESK_SUBKIND.claudeUsageLimit,
            ...text,
            orgIds: orgs,
            mail: { subject: text.title, text: `${text.body}\n` },
          },
        ]
      : [];
    wanted.push(
      ...(await accountUsageNotices(
        tx,
        w.name,
        runtimes.find((r) => r.id === 'claude-code'),
        orgs,
        now,
        key,
        utcLabel,
      )),
    );
    return reconcile(ctx, tx, ws, DESK_SUBKIND.claudeUsageLimit, key, wanted);
  });
  await sendMails(ctx, ws, mails);
}

/** After an `mcp.servers` report: a notice per granted server of the workstation that needs a sign-in. */
export async function syncMcpSignInNotices(ctx: Ctx, ws: WsRef, report: unknown): Promise<void> {
  const servers = ((report as { servers?: unknown[] } | null)?.servers ?? []).flatMap((s) => {
    const p = McpServerInfoSchema.safeParse(s);
    return p.success ? [p.data] : [];
  });
  const need = servers.filter((s) => s.authState === 'needs_sign_in');
  const w = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  if (!w) return;
  await withAppendTx(ctx.pool, async (tx) => {
    const wanted: Notice[] = [];
    if (need.length > 0) {
      const orgs = await agentOrgs(tx, ws.id);
      for (const s of need) {
        const granted = await rows<{ org_id: string }>(
          tx,
          `SELECT DISTINCT org_id FROM projects WHERE status='active' AND $1 = ANY(mcp_servers) AND org_id = ANY($2::uuid[])`,
          [s.name, orgs],
        );
        if (granted.length === 0) continue;
        wanted.push({
          key: `mcp_signin:${ws.id}:${s.name}`,
          subkind: DESK_SUBKIND.mcpNeedsSignIn,
          title: `${s.server} needs sign-in on ${w.name}`,
          body: `The ${s.plugin} plugin's ${s.server} server is granted to a project but is not signed in on ${w.name}, so agents there cannot use it. ${mcpSignInInstruction(s.server, w.name)}`,
          orgIds: granted.map((g) => g.org_id),
        });
      }
    }
    await reconcile(ctx, tx, ws, DESK_SUBKIND.mcpNeedsSignIn, `mcp_signin:${ws.id}:`, wanted);
  });
}

// ---------------------------------------------------------------- local steps (easy-runner-setup)

export interface LocalStepNoticeInput {
  key: string;
  kind: string;
  summary: string;
  /** What to paste on the workstation; none for a page-only step (the ceiling, raised on the approvals page). */
  command?: string;
  cardIds: string[];
  /** The DevOps request a held shift start belongs to (so cancelling the request closes the notice). */
  devopsRequestId?: string;
}

/**
 * One plain sentence and the command, for a step that waits on the workstation (no mail: Overnight decision 11). A step
 * with no command (the ceiling) names the section of the approvals page on the workstation, with its address when the
 * workstation reported its approvals page port.
 */
export const localStepText = (
  workstation: string,
  step: { summary: string; command?: string },
  sentence: string,
  windowPort?: number | null,
): { title: string; body: string } => {
  const title = `Waiting on ${workstation}: ${step.summary}`.slice(0, 200);
  if (step.command)
    return {
      title,
      body: `${sentence}\n\nOn ${workstation}, paste this into a terminal:\n\n${step.command}`,
    };
  const url = ceilingPageUrl(windowPort);
  return {
    title,
    body: url
      ? `${sentence}\n\nOn ${workstation}, open ${CEILING_SECTION}:\n\n${url}`
      : `${sentence}\n\nOn ${workstation}, open ${CEILING_SECTION}.`,
  };
};

/**
 * gate-fixes-5 (R7): the local deny command of a held item's notice (`held:<id>` whose command is `<cli> approve <id>`):
 * `<cli> deny <id>`, kept only when the shared grammar accepts it. Null for every other step (a setup step has no deny).
 */
export function heldDenyCommand(key: string, command: string): string | null {
  if (!key.startsWith('held:')) return null;
  const id = key.slice('held:'.length);
  const m = /^(.*) approve (\S+)$/.exec(command);
  if (!m || m[2] !== id) return null;
  const deny = `${m[1]} deny ${id}`;
  return localCommandOk(command) && localCommandOk(deny) ? deny : null;
}

/**
 * After `approvals.held`: one desk notice per local step and per held item that carries a command, raised, replaced and
 * closed with the list. The card that waits gets it through `affectedCardIds`. Never mailed.
 */
export async function syncLocalStepNotices(
  ctx: Ctx,
  ws: WsRef,
  steps: LocalStepNoticeInput[],
  /** The sentence of a step kind on the workstation's operating system (a Mac gets no Linux advice). */
  sentenceOf: (kind: string, platform?: string | null) => string,
  /** The port of the workstation's approvals page, for the address of a page-only step. */
  windowPort?: number | null,
): Promise<void> {
  const w = await one<{ name: string; platform: string | null }>(
    ctx.pool,
    'SELECT name, platform FROM workstations WHERE id=$1',
    [ws.id],
  );
  if (!w) return;
  const prefix = `local_step:${ws.id}:`;
  await withAppendTx(ctx.pool, async (tx) => {
    const orgIds = await agentOrgs(tx, ws.id);
    const ownOrgs =
      orgIds.length > 0
        ? orgIds
        : (
            await rows<{ org_id: string }>(
              tx,
              `SELECT org_id FROM workstation_org_serving WHERE workstation_id=$1 AND serving`,
              [ws.id],
            )
          ).map((r) => r.org_id);
    const wanted = steps.map((s) => ({
      key: `${prefix}${s.key}`,
      subkind: DESK_SUBKIND.workstationLocalStep,
      ...localStepText(w.name, s, sentenceOf(s.kind, w.platform), windowPort),
      orgIds: ownOrgs,
      affectedCardIds: s.cardIds,
      data: {
        ...(s.command ? { command: s.command } : {}),
        stepKind: s.kind,
        workstationName: w.name,
        ...(w.platform ? { platform: w.platform } : {}),
        ...(s.devopsRequestId ? { devopsRequestId: s.devopsRequestId } : {}),
        ...(s.command && heldDenyCommand(s.key, s.command)
          ? { denyCommand: heldDenyCommand(s.key, s.command) }
          : {}),
      },
    }));
    // A held item's notice the owner closed stays closed while that item still waits (T6). Other steps come back.
    const heldKeys = steps.filter((s) => s.key.startsWith('held:')).map((s) => `${prefix}${s.key}`);
    return reconcile(ctx, tx, ws, DESK_SUBKIND.workstationLocalStep, prefix, wanted, heldKeys);
  });
}

export const windowErrorText = (
  workstation: string,
  error: string,
  local: RunnerCliInfo | null | undefined,
): { title: string; body: string } => ({
  title: `Approvals page could not start on ${workstation}`,
  body: `Approvals page could not start on ${workstation}: ${error}. Stop that program, or run \`${runnerCommandText(local, 'approvals port <new port>').text}\` on that computer and pair your browser again. The copy-paste commands keep working.`,
});

/** After hello: raise the "Approvals page could not start" notice, or close it when the page runs again. */
export async function syncWindowErrorNotice(
  ctx: Ctx,
  ws: WsRef,
  local: (RunnerCliInfo & { windowError?: string | undefined }) | undefined,
): Promise<void> {
  const w = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  if (!w) return;
  const key = `window_error:${ws.id}`;
  await withAppendTx(ctx.pool, async (tx) =>
    reconcile(
      ctx,
      tx,
      ws,
      DESK_SUBKIND.workstationWindowError,
      key,
      local?.windowError
        ? [
            {
              key,
              subkind: DESK_SUBKIND.workstationWindowError,
              ...windowErrorText(w.name, local.windowError, local),
              orgIds: await agentOrgs(tx, ws.id),
            },
          ]
        : [],
    ),
  );
}

// ---------------------------------------------------------------- broken clones (A25b)

/** A clone must stay broken this long before it raises a Desk item (a sandboxed command can hold a placeholder briefly). */
export const BROKEN_CLONE_NOTICE_AFTER_MS = 5 * 60_000;

export interface BrokenCloneHit {
  repoId: string;
  repoName: string;
  projectName: string;
  orgId: string;
  localPath: string;
  error: string;
  brokenSince: Date;
}

const nameList = (names: string[]): string => [...new Set(names)].sort().join(', ');

/**
 * After a repository match: one notice per broken clone (a clone that has stayed broken for a while), closed by itself
 * when a later report no longer lists it. Mailed once.
 */
export async function syncBrokenCloneNotices(ctx: Ctx, ws: WsRef, hits: BrokenCloneHit[]): Promise<void> {
  const w = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  if (!w) return;
  const now = ctx.clock.now().getTime();
  const byPath = new Map<string, BrokenCloneHit[]>();
  for (const h of hits) byPath.set(h.localPath, [...(byPath.get(h.localPath) ?? []), h]);
  const wanted: Notice[] = [];
  for (const [localPath, group] of byPath) {
    const since = Math.min(...group.map((g) => g.brokenSince.getTime()));
    if (now - since < BROKEN_CLONE_NOTICE_AFTER_MS) continue;
    const error = group[0]?.error ?? '';
    const repoNames = nameList(group.map((g) => g.repoName));
    const projectNames = nameList(group.map((g) => g.projectName));
    const title = `The clone of ${repoNames} on ${w.name} is broken`;
    const body = `Git cannot read the clone at ${localPath} on ${w.name}: ${error}.

Cards of ${projectNames} that need ${repoNames} cannot start on ${w.name} until the clone works again.

How to fix it on ${w.name}: if the .git folder holds empty files left by an interrupted command (for example commondir, MERGE_HEAD, config.lock, or files named \`*.claude-sandbox-quarantine-*\`), move the empty ones aside. \`find ${localPath}/.git -maxdepth 1 -type f -empty\` lists them. Never delete a file that is not empty. If git still fails, clone the repository again. This notice closes by itself once the Guildwise app finds the clone healthy again (it re-checks every 10 minutes, and at every start).`;
    wanted.push({
      key: `broken_clone:${ws.id}:${createHash('sha256').update(localPath).digest('hex').slice(0, 16)}`,
      subkind: DESK_SUBKIND.brokenClone,
      title,
      body,
      orgIds: [...new Set(group.map((g) => g.orgId))],
      data: { localPath, error, repoIds: [...new Set(group.map((g) => g.repoId))] },
      mail: { subject: title, text: `${body}\n` },
    });
  }
  const mails = await withAppendTx(ctx.pool, async (tx) =>
    reconcile(ctx, tx, ws, DESK_SUBKIND.brokenClone, `broken_clone:${ws.id}:`, wanted),
  );
  await sendMails(ctx, ws, mails);
}

/** The Desk text of a low-disk notice; fixed for the whole episode (`reconcile` would replace an item whose text changes). */
export function lowDiskText(
  workstation: string,
  s: Pick<
    DiskStatusPayload,
    'freeBytes' | 'path' | 'warnBytes' | 'stopBytes' | 'resumeBytes' | 'warnClearBytes' | 'breakdown'
  >,
): { title: string; body: string } {
  const free = s.freeBytes === null ? 'unknown' : formatDiskGb(s.freeBytes);
  const b = s.breakdown;
  let uses: string;
  if (!b || b.state === 'pending' || (b.state === 'failed' && b.items.length === 0))
    uses = `What uses the space could not be measured${b?.note ? ` (${b.note})` : ''}.`;
  else {
    const list = [...b.items]
      .sort((x, y) => y.bytes - x.bytes)
      .map(
        (i) =>
          `${DISK_USAGE_LABEL[i.category]} ${formatDiskGb(i.bytes)}${i.elsewhere ? ' (on another drive)' : ''}`,
      )
      .join(', ');
    uses = `What uses the most: ${list}.`;
    if (b.state !== 'complete')
      uses += ` The breakdown is incomplete. Not measured: ${b.note ?? 'part of it'}.`;
  }
  return {
    title: `Low disk space on ${workstation}: ${free} free`,
    body: `${workstation} has ${free} free on the drive that holds the Guildwise app's data (${s.path}); the warning limit is ${formatDiskGb(s.warnBytes)}. Below ${formatDiskGb(s.stopBytes)} it starts no new shifts (running shifts go on) until ${formatDiskGb(s.resumeBytes)} is free again. ${uses} Free space by removing card folders of finished cards, pruning Docker or clearing caches; the Guildwise app deletes nothing itself. This notice closes by itself once ${formatDiskGb(s.warnClearBytes)} is free.`,
  };
}

/** How long a notice waits for a pending breakdown at the start of an episode before it is raised without it. */
export const LOW_DISK_BREAKDOWN_WAIT_MS = 5 * 60_000;

/**
 * After a `disk.status`: one Desk notice for the workstation's owner per low-disk episode. The episode starts with the
 * first `warning` / `stop` report (`workstations.low_disk_since`) and ends with an `ok` report, which closes the notice.
 * `unknown` (a failed reading) changes nothing. The notice goes to one organization, so the owner gets exactly one item;
 * it is raised once and never re-worded during the episode, and one the owner dismissed stays dismissed.
 */
export async function syncLowDiskNotice(ctx: Ctx, ws: WsRef, s: DiskStatusPayload): Promise<void> {
  if (s.level === 'unknown') return;
  const prefix = `low_disk:${ws.id}:`;
  if (s.level === 'ok') {
    await withAppendTx(ctx.pool, async (tx) => {
      const w = await one<{ low_disk_since: Date | null }>(
        tx,
        'SELECT low_disk_since FROM workstations WHERE id=$1',
        [ws.id],
      );
      if (!w?.low_disk_since) return;
      await reconcile(ctx, tx, ws, DESK_SUBKIND.workstationLowDisk, prefix, []);
      await one(tx, 'UPDATE workstations SET low_disk_since=NULL WHERE id=$1 RETURNING id', [ws.id]);
    });
    return;
  }
  const now = ctx.clock.now();
  const mails = await withAppendTx(ctx.pool, async (tx) => {
    await one(
      tx,
      'UPDATE workstations SET low_disk_since=$2 WHERE id=$1 AND low_disk_since IS NULL RETURNING id',
      [ws.id, now],
    );
    const w = await one<{ name: string; low_disk_since: Date | null }>(
      tx,
      'SELECT name, low_disk_since FROM workstations WHERE id=$1',
      [ws.id],
    );
    if (!w?.low_disk_since) return [];
    const since = new Date(w.low_disk_since);
    if (s.breakdown?.state === 'pending' && now.getTime() - since.getTime() < LOW_DISK_BREAKDOWN_WAIT_MS)
      return [];
    const key = `${prefix}${since.toISOString()}`;
    const existing = await one(
      tx,
      `SELECT id FROM desk_items WHERE subkind=$1 AND addressee_user_id=$2 AND data->>'key'=$3 LIMIT 1`,
      [DESK_SUBKIND.workstationLowDisk, ws.userId, key],
    );
    if (existing) return [];
    const orgs = (await agentOrgs(tx, ws.id)).sort();
    const orgId = orgs[0];
    if (!orgId) {
      ctx.log.warn(
        { workstationId: ws.id },
        'low disk notice not raised: no organization uses this workstation',
      );
      return [];
    }
    const text = lowDiskText(w.name, s);
    return reconcile(
      ctx,
      tx,
      ws,
      DESK_SUBKIND.workstationLowDisk,
      prefix,
      [
        {
          key,
          subkind: DESK_SUBKIND.workstationLowDisk,
          ...text,
          orgIds: [orgId],
          mail: { subject: text.title, text: `${text.body}\n` },
          data: {
            freeBytes: s.freeBytes,
            warnBytes: s.warnBytes,
            stopBytes: s.stopBytes,
            ...(s.breakdown ? { breakdown: s.breakdown } : {}),
          },
        },
      ],
      [key],
    );
  });
  await sendMails(ctx, ws, mails);
}
