import { createHash } from 'node:crypto';
import { isPlainMailbox, streamId } from '@aom/shared';
import type { OrgAccess } from '../auth/org-context.ts';
import { signValue, verifySigned } from '../auth/secrets.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, HttpError } from '../errors.ts';
import { senderOf } from '../mail/sender.ts';
import { orgScope, SYSTEM_ACTOR, userActor } from './common.ts';

/** Signing purpose of the confirmation link; a token of another purpose means nothing here. */
export const REPLY_ADDRESS_PURPOSE = 'org-reply-address';
/** How long a confirmation link is good for. */
export const REPLY_ADDRESS_LINK_HOURS = 48;

export interface ReplyAddressState {
  address: string | null;
  verified: boolean;
  pending: string | null;
}

const hashOf = (address: string) => createHash('sha256').update(address.toLowerCase()).digest('hex');

function requireManager(a: OrgAccess): void {
  if (a.role !== 'owner' && a.role !== 'admin')
    throw forbidden('only the Owner and Admins can change the reply address');
}

/** The organization's reply address: the confirmed one and the one waiting for its link. */
export async function replyAddressOf(ctx: Ctx, orgId: string): Promise<ReplyAddressState> {
  const r = await one(
    ctx.pool,
    'SELECT reply_address, reply_address_verified_at, reply_address_pending FROM organizations WHERE id=$1',
    [orgId],
  );
  return {
    address: (r?.reply_address as string | null) ?? null,
    verified: !!(r?.reply_address && r.reply_address_verified_at),
    pending: (r?.reply_address_pending as string | null) ?? null,
  };
}

/**
 * Asks for a new reply address: records it as pending and mails a signed confirmation link to it. It counts only once
 * someone opened that link, so nobody can name an address they cannot read. Needs outbound mail.
 */
export async function requestReplyAddress(ctx: Ctx, a: OrgAccess, raw: string): Promise<ReplyAddressState> {
  requireManager(a);
  const address = raw.trim();
  if (!isPlainMailbox(address)) throw badRequest('invalid_address', 'enter one plain e-mail address');
  if (!ctx.config.journeyMail.ready || !senderOf(ctx.config.mailFrom))
    throw conflict('mail_not_configured', 'outbound mail is not set up on this server');
  const org = await withAppendTx(ctx.pool, async (tx) => {
    const o = await one(tx, 'SELECT id, name FROM organizations WHERE id=$1 FOR UPDATE', [a.orgId]);
    if (!o) throw new HttpError(404, 'not_found', 'not found');
    await ctx.store.append(
      [
        {
          streamId: streamId.org(a.orgId),
          event: {
            type: 'OrgReplyAddressRequested',
            payload: { orgId: a.orgId, address, by: a.session.user.id },
          },
          actor: userActor(a.session.user.id),
          scope: orgScope(a.orgId),
        },
      ],
      { tx },
    );
    return o;
  });
  const exp = ctx.clock.now().getTime() + REPLY_ADDRESS_LINK_HOURS * 3_600_000;
  const token = await signValue(ctx, REPLY_ADDRESS_PURPOSE, `${a.orgId}.${hashOf(address)}.${exp}`);
  const link = `${ctx.config.publicOrigin}/confirm-reply-address?token=${encodeURIComponent(token)}`;
  try {
    await ctx.mailer.send({
      to: address,
      subject: `Confirm the reply address of ${org.name}`,
      text: [
        `Someone at ${org.name} asked to use this address for replies to messages sent to people outside the organization.`,
        '',
        `Open this link within ${REPLY_ADDRESS_LINK_HOURS} hours to confirm it:`,
        link,
        '',
        'If you did not expect this, ignore this message; nothing changes.',
      ].join('\n'),
      kind: 'org.reply-address',
      orgId: a.orgId,
      sensitive: true,
    });
  } catch (err) {
    ctx.log.error({ err, orgId: a.orgId }, 'reply address confirmation mail failed');
    throw new HttpError(502, 'mail_failed', 'the confirmation mail could not be sent; try again later');
  }
  return replyAddressOf(ctx, a.orgId);
}

/**
 * Confirms a pending reply address from its link. The signature, the expiry and the pending address (by its hash) must
 * all match; a link for an address that was replaced since is refused. Every refusal is the same answer.
 */
export async function confirmReplyAddress(ctx: Ctx, token: string): Promise<void> {
  const refused = () => badRequest('invalid_link', 'this link is not valid or has expired');
  const value = await verifySigned(ctx, REPLY_ADDRESS_PURPOSE, token);
  if (!value) throw refused();
  const [orgId, hash, expRaw] = value.split('.');
  const exp = Number(expRaw);
  if (!orgId || !hash || !Number.isFinite(exp) || exp < ctx.clock.now().getTime()) throw refused();
  await withAppendTx(ctx.pool, async (tx) => {
    const o = await one(
      tx,
      'SELECT reply_address, reply_address_pending FROM organizations WHERE id=$1 FOR UPDATE',
      [orgId],
    );
    const pending = o?.reply_address_pending as string | null | undefined;
    if (!pending || hashOf(pending) !== hash) {
      if (o?.reply_address && hashOf(o.reply_address as string) === hash) return; // opened twice
      throw refused();
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.org(orgId),
          event: { type: 'OrgReplyAddressVerified', payload: { orgId, address: pending } },
          actor: SYSTEM_ACTOR,
          scope: orgScope(orgId),
        },
      ],
      { tx },
    );
  });
}

/** Removes the reply address (confirmed and pending). Journeys with a Send a message step can then not go live. */
export async function clearReplyAddress(ctx: Ctx, a: OrgAccess): Promise<ReplyAddressState> {
  requireManager(a);
  await withAppendTx(ctx.pool, async (tx) => {
    await one(tx, 'SELECT id FROM organizations WHERE id=$1 FOR UPDATE', [a.orgId]);
    await ctx.store.append(
      [
        {
          streamId: streamId.org(a.orgId),
          event: { type: 'OrgReplyAddressCleared', payload: { orgId: a.orgId, by: a.session.user.id } },
          actor: userActor(a.session.user.id),
          scope: orgScope(a.orgId),
        },
      ],
      { tx },
    );
  });
  return replyAddressOf(ctx, a.orgId);
}
