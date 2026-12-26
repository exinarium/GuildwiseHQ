import { randomUUID } from 'node:crypto';
import {
  buildDesktopOpenUrl,
  type CreateDesktopLinkRequest,
  type DesktopLinkSession,
  type DesktopProgressRequest,
  type FirmwareGuide,
  firmwareGuideFor,
  type InstallerOs,
  PAIRING_LINK_TOKEN_PATTERN,
  PAIRING_LINK_TOKEN_PREFIX,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { randomToken, sha256Hex } from '../crypto.ts';
import { exec, one } from '../db/sql.ts';
import { withAppendTx, withTx } from '../db/tx.ts';
import { desktopRelease } from '../installer/desktop-release.ts';
import { cleanName } from '../installer/render.ts';
import { notifyUsers } from '../push/notifier.ts';
import { appendInstallerStep, INSTALLER_TTL_MS } from './installer.ts';
import { createPairingCode } from './workstations.ts';

/** `gwpl_` + 32 random bytes (base64url): the prefix lets every redactor and secret scanner find it. */
export const newPairingLinkToken = (): string => `${PAIRING_LINK_TOKEN_PREFIX}${randomToken(32)}`;

/** The download path of the desktop app for one system; the token is in the query, which every log layer redacts. */
export const desktopDownloadPath = (os: InstallerOs): string => `/desktop/download/${os}`;

/**
 * A desktop app download for the signed-in user: a one-time link token (30 minutes) and an ordinary pairing code as the
 * fallback, in one group (one of the two pairs, once), and an installer session the page follows. A new download retires
 * the user's earlier unused desktop downloads; terminal installer sessions are left alone.
 */
export async function createDesktopLink(
  ctx: Ctx,
  user: AuthSession['user'],
  input: CreateDesktopLinkRequest,
): Promise<DesktopLinkSession> {
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + INSTALLER_TTL_MS);
  const token = newPairingLinkToken();
  const groupId = randomUUID();
  const name = cleanName(input.name ?? '');
  const made = await withAppendTx(ctx.pool, async (tx) => {
    const prior = await tx.query(
      `SELECT id, pairing_code_id, fallback_code_id FROM installer_sessions
        WHERE user_id=$1 AND channel='desktop' AND expires_at > $2`,
      [user.id, now],
    );
    const ids = prior.rows.flatMap((r) => [r.pairing_code_id, r.fallback_code_id]).filter(Boolean);
    if (ids.length)
      await exec(
        tx,
        `UPDATE pairing_codes SET expires_at=$2 WHERE id = ANY($1::uuid[]) AND used_at IS NULL`,
        [ids, now],
      );
    if (prior.rows.length)
      await exec(tx, `UPDATE installer_sessions SET expires_at=$2 WHERE id = ANY($1::uuid[])`, [
        prior.rows.map((r) => r.id),
        now,
      ]);
    const link = await one(
      tx,
      `INSERT INTO pairing_codes (user_id, code_hash, expires_at, created_at, kind, group_id)
       VALUES ($1,$2,$3,$4,'link',$5) RETURNING id`,
      [user.id, sha256Hex(token), expiresAt, now, groupId],
    );
    const code = await createPairingCode(ctx, user, { ttlMs: INSTALLER_TTL_MS, groupId, tx });
    // the desktop session has no script token: the column wants a unique value, so it gets one nobody knows
    const row = await one(
      tx,
      `INSERT INTO installer_sessions
         (user_id, token_hash, os, workstation_name, pairing_code_id, fallback_code_id, channel, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'desktop',$7,$8) RETURNING id`,
      [user.id, sha256Hex(randomToken(24)), input.os, name, link?.id, code.id, now, expiresAt],
    );
    return { id: String(row?.id), code };
  });
  const origin = ctx.config.publicOrigin;
  const release = await desktopRelease(ctx.config, input.os);
  return {
    id: made.id,
    os: input.os,
    expiresAt: expiresAt.toISOString(),
    downloadUrl: `${origin}${desktopDownloadPath(input.os)}?token=${encodeURIComponent(token)}`,
    openUrl: buildDesktopOpenUrl({ server: origin, token }),
    release: release ? { version: release.version, size: release.size } : null,
    code: { code: made.code.code, expiresAt: made.code.expiresAt },
  };
}

/**
 * A download through the link: notes when it happened (first time only). It never spends the token, and a token that
 * is unknown, used or expired changes nothing (the file is public; the app shows the code fallback).
 */
export async function noteDesktopDownload(ctx: Ctx, token: string | undefined): Promise<void> {
  if (!token || !PAIRING_LINK_TOKEN_PATTERN.test(token)) return;
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `UPDATE installer_sessions i SET downloaded_at = COALESCE(i.downloaded_at, $2)
       FROM pairing_codes c
      WHERE c.id = i.pairing_code_id AND i.channel='desktop' AND c.kind='link' AND c.code_hash=$1
        AND c.used_at IS NULL AND c.expires_at > $2`,
    [sha256Hex(token), now],
  );
}

/** Where the guide e-mail and push point: the help section that has the same steps. */
export const GUIDE_HELP_PATH = '/help/install-troubleshooting#windows-virtualization';

/** The e-mail with the virtualization guide (fixed content: the maker's 4 steps, nothing from the request but the model). */
export function virtualizationGuideMail(
  guide: FirmwareGuide,
  helpUrl: string,
): { subject: string; text: string } {
  const title = guide.displayName
    ? `Switch on virtualization: ${guide.displayName}`
    : 'Switch on virtualization';
  const steps = guide.steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  return {
    subject: title,
    text: `${title}\n\n${steps}\n\nThe same steps with pictures: ${helpUrl}\n`,
  };
}

/**
 * A progress report from the desktop app's Windows setup (the download link's token is the credential; it is not
 * spent). The step goes on the desktop session the web page follows. Virtualization off sends the guide for the
 * computer's maker and model to the person's phone (e-mail and push), once per session. Null: no such session.
 */
export async function recordDesktopProgress(
  ctx: Ctx,
  token: string,
  input: DesktopProgressRequest,
): Promise<{ guideSent: boolean } | null> {
  if (!PAIRING_LINK_TOKEN_PATTERN.test(token)) return null;
  const now = ctx.clock.now();
  const wantsGuide = input.status === 'needs_you' && input.reason === 'virtualization_off';
  const guide = wantsGuide
    ? firmwareGuideFor({
        maker: input.maker ?? null,
        model: input.model ?? null,
        modelName: input.modelName ?? null,
        cpuVendor: input.cpuVendor ?? null,
      })
    : null;
  const r = await withTx(ctx.pool, async (tx) => {
    const s = await one(
      tx,
      `SELECT i.id, i.user_id, i.guide_sent_at, jsonb_array_length(i.steps) AS n
         FROM installer_sessions i JOIN pairing_codes c ON c.id = i.pairing_code_id
        WHERE i.channel='desktop' AND c.kind='link' AND c.code_hash=$1 AND c.used_at IS NULL AND c.expires_at > $2
        FOR UPDATE OF i`,
      [sha256Hex(token), now],
    );
    if (!s) return null;
    await appendInstallerStep(
      tx,
      s.id,
      Number(s.n),
      { ...input, model: guide?.displayName ?? undefined },
      now,
    );
    const already = s.guide_sent_at !== null && s.guide_sent_at !== undefined;
    if (wantsGuide && !already)
      await exec(tx, 'UPDATE installer_sessions SET guide_sent_at=$2 WHERE id=$1', [s.id, now]);
    return { sessionId: String(s.id), userId: String(s.user_id), send: wantsGuide && !already, already };
  });
  if (!r) return null;
  if (!r.send || !guide) return { guideSent: r.already };
  const sent = await sendFirmwareGuide(ctx, r.userId, r.sessionId, guide);
  // nothing reached the person: release the claim so the next report (check again) tries again
  if (!sent)
    await exec(
      ctx.pool,
      'UPDATE installer_sessions SET guide_sent_at=NULL WHERE id=$1 AND guide_sent_at=$2',
      [r.sessionId, now],
    );
  return { guideSent: sent };
}

/** E-mails the guide to the person's sign-in address and pushes it to their phone; true when either went out. */
export async function sendFirmwareGuide(
  ctx: Ctx,
  userId: string,
  sessionId: string,
  guide: FirmwareGuide,
): Promise<boolean> {
  const helpUrl = `${ctx.config.publicOrigin}${GUIDE_HELP_PATH}`;
  const mail = virtualizationGuideMail(guide, helpUrl);
  let mailOk = false;
  try {
    const u = await one<{ email: string | null }>(ctx.pool, 'SELECT email FROM users WHERE id=$1', [userId]);
    if (u?.email) {
      await ctx.mailer.send({
        to: u.email,
        subject: mail.subject,
        text: mail.text,
        kind: 'installer.virtualization-guide',
      });
      mailOk = true;
    }
  } catch {
    // no mail: the push may still reach the phone
  }
  let pushed: string[] = [];
  try {
    pushed = await notifyUsers(ctx, [userId], {
      category: 'runner_alerts',
      subject: `virt-guide:${sessionId}`,
      state: 'sent',
      title: mail.subject,
      body: guide.steps[0],
      url: GUIDE_HELP_PATH,
      priority: 'blocking',
      orgId: null,
    });
  } catch {
    // no push
  }
  return mailOk || pushed.length > 0;
}
