import { randomBytes } from 'node:crypto';
import { isOrgOperational, isOrgOwner, labelOfHost, safeCopyPath } from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { exec, one } from '../db/sql.ts';
import type { StoredEvent } from '../eventstore/types.ts';

/** How long a first-visit code lives, and the copy cookie at most. */
export const COPY_GRANT_TTL_MS = 60_000;
export const COPY_SESSION_MAX_MS = 7 * 24 * 3600_000;
/** How long an "is still the owner" answer is reused (cleared at once by membership events). */
export const COPY_OWNER_TTL_MS = 30_000;
/** The app's idle limit for a session (the same as `lookupSession`). */
const APP_IDLE_MS = 7 * 24 * 3600_000;

export type Authorized = { kind: 'redirect'; url: string } | { kind: 'refused' };

/**
 * Who may open an address: the owner of the copy's organization, signed in to Guildwise, checked on every request. A
 * refusal is always the same answer, so a label cannot be probed for existence or for who owns it.
 */
export class CopyAccess {
  private ownerCache = new Map<string, { at: number; ok: Promise<boolean> }>();
  private open = new Map<string, Set<() => void>>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly ctx: Ctx) {}

  start(): void {
    this.unsubscribe = this.ctx.store.subscribe((e) => this.onEvent(e));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async isOwner(orgId: string, userId: string): Promise<boolean> {
    const org = await one(this.ctx.pool, 'SELECT status FROM organizations WHERE id=$1', [orgId]);
    if (!org || !isOrgOperational(org.status as string)) return false;
    const u = await one(this.ctx.pool, 'SELECT status FROM users WHERE id=$1', [userId]);
    if (u?.status !== 'active') return false;
    return isOrgOwner({ orgRole: await orgRoleOf(this.ctx.pool, userId, orgId) });
  }

  /** 30 s cache per organization and user. */
  ownerOf(orgId: string, userId: string): Promise<boolean> {
    const key = `${orgId}:${userId}`;
    const now = this.ctx.clock.now().getTime();
    let hit = this.ownerCache.get(key);
    if (!hit || now - hit.at >= COPY_OWNER_TTL_MS) {
      const fresh = { at: now, ok: this.isOwner(orgId, userId) };
      hit = fresh;
      this.ownerCache.set(key, fresh);
      fresh.ok.catch(() => {
        if (this.ownerCache.get(key) === fresh) this.ownerCache.delete(key);
      });
    }
    return hit.ok.catch(() => false);
  }

  /** `POST /api/copy-access/authorize`: a signed-in user asks to open `host`. */
  async authorize(session: AuthSession, input: { host: string; path: string }): Promise<Authorized> {
    const { ctx } = this;
    const domain = ctx.config.copy.domain;
    const label = domain ? labelOfHost(input.host, domain) : null;
    if (!domain || !label) return { kind: 'refused' };
    const a = await one(ctx.pool, 'SELECT id, org_id FROM copy_addresses WHERE label=$1', [label]);
    if (!a || !(await this.ownerOf(a.org_id as string, session.user.id))) return { kind: 'refused' };
    const code = randomBytes(32).toString('base64url');
    const now = ctx.clock.now();
    await exec(
      ctx.pool,
      `INSERT INTO copy_access_grants (code_hash, address_id, user_id, session_id, path, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        sha256Hex(code),
        a.id,
        session.user.id,
        session.sessionId,
        safeCopyPath(input.path),
        new Date(now.getTime() + COPY_GRANT_TTL_MS),
      ],
    );
    return {
      kind: 'redirect',
      url: `${ctx.config.copy.scheme}://${label}.${domain}/__guildwise/enter?code=${encodeURIComponent(code)}`,
    };
  }

  /** `/__guildwise/enter` on the copy host: turns a single-use code into a copy session, bound to the app session. */
  async enter(
    code: string,
    label: string,
  ): Promise<{ token: string; path: string; maxAgeSec: number } | null> {
    const { ctx } = this;
    const now = ctx.clock.now();
    const g = await one(
      ctx.pool,
      `UPDATE copy_access_grants SET used_at=$2 WHERE code_hash=$1 AND used_at IS NULL AND expires_at > $2
         RETURNING address_id, user_id, session_id, path`,
      [sha256Hex(code), now],
    );
    if (!g) return null;
    const a = await one(ctx.pool, 'SELECT label, org_id FROM copy_addresses WHERE id=$1', [g.address_id]);
    if (!a || a.label !== label) return null;
    const app = await this.appSession(g.session_id as string, now);
    if (!app || app.userId !== g.user_id) return null;
    if (!(await this.ownerOf(a.org_id as string, g.user_id as string))) return null;
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Math.min(app.expiresAt.getTime(), now.getTime() + COPY_SESSION_MAX_MS));
    await exec(
      ctx.pool,
      `INSERT INTO copy_sessions (token_hash, address_id, user_id, app_session_id, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [sha256Hex(token), g.address_id, g.user_id, g.session_id, now, expires],
    );
    return {
      token,
      path: safeCopyPath(g.path as string),
      maxAgeSec: Math.max(60, Math.floor((expires.getTime() - now.getTime()) / 1000)),
    };
  }

  /** Is this app session still alive (not sliding it)? */
  private async appSession(
    sessionId: string,
    now: Date,
  ): Promise<{ userId: string; expiresAt: Date } | null> {
    const s = await one(
      this.ctx.pool,
      `SELECT user_id, expires_at, last_seen_at FROM auth_sessions WHERE id=$1`,
      [sessionId],
    );
    if (!s) return null;
    const expiresAt = new Date(s.expires_at);
    if (expiresAt <= now || now.getTime() - new Date(s.last_seen_at).getTime() > APP_IDLE_MS) return null;
    return { userId: s.user_id as string, expiresAt };
  }

  /**
   * Every request: the copy cookie is for this address, its app session is alive and its user is still the owner.
   * Returns the user, or null for every kind of refusal.
   */
  async check(token: string | undefined, label: string): Promise<{ userId: string; orgId: string } | null> {
    if (!token) return null;
    const { ctx } = this;
    const now = ctx.clock.now();
    const s = await one(
      ctx.pool,
      `SELECT cs.user_id, cs.app_session_id, cs.expires_at, a.org_id
         FROM copy_sessions cs JOIN copy_addresses a ON a.id = cs.address_id
        WHERE cs.token_hash=$1 AND a.label=$2`,
      [sha256Hex(token), label],
    );
    if (!s || new Date(s.expires_at) <= now) return null;
    const app = await this.appSession(s.app_session_id as string, now);
    if (!app || app.userId !== s.user_id) return null;
    if (!(await this.ownerOf(s.org_id as string, s.user_id as string))) return null;
    return { userId: s.user_id as string, orgId: s.org_id as string };
  }

  /** A proxied connection of this user: closed at once when they stop being the owner. Returns the unregister. */
  track(orgId: string, userId: string, close: () => void): () => void {
    const key = `${orgId}:${userId}`;
    let set = this.open.get(key);
    if (!set) {
      set = new Set();
      this.open.set(key, set);
    }
    set.add(close);
    return () => {
      set?.delete(close);
      if (set?.size === 0 && this.open.get(key) === set) this.open.delete(key);
    };
  }

  /** Removes used and expired codes and expired copy sessions. */
  async sweep(): Promise<void> {
    const now = this.ctx.clock.now();
    await exec(this.ctx.pool, 'DELETE FROM copy_access_grants WHERE used_at IS NOT NULL OR expires_at < $1', [
      now,
    ]);
    await exec(this.ctx.pool, 'DELETE FROM copy_sessions WHERE expires_at < $1', [now]);
  }

  /** A user signed out: their copy sessions end with the app session. */
  private async revalidate(orgId: string | null, userId: string): Promise<void> {
    for (const k of [...this.ownerCache.keys()])
      if (k.endsWith(`:${userId}`) && (!orgId || k.startsWith(`${orgId}:`))) this.ownerCache.delete(k);
    for (const [key, closers] of [...this.open]) {
      const [org, user] = key.split(':');
      if (user !== userId || (orgId && org !== orgId)) continue;
      if (await this.ownerOf(org as string, userId).catch(() => false)) continue;
      for (const close of [...closers]) close();
    }
  }

  private async onEvent(e: StoredEvent): Promise<void> {
    const p = e.event.payload as Record<string, any>;
    try {
      switch (e.event.type) {
        case 'OrgMemberRoleChanged':
          return await this.revalidate(p.orgId, p.userId);
        case 'OrgOwnershipTransferred':
          await this.revalidate(p.orgId, p.fromUserId);
          return await this.revalidate(p.orgId, p.toUserId);
        case 'OrgMemberRemoved':
          return await this.revalidate(p.orgId, p.userId);
        case 'UserDeactivated':
          return await this.revalidate(null, p.userId);
      }
    } catch (err) {
      this.ctx.log.error({ err: (err as Error)?.name }, 'copy address membership event failed');
    }
  }
}
