import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAIR_CODE_RE } from '@aom/shared';
import { z } from 'zod';
import { writeFileAtomic } from '../policy/store.ts';
import { PENDING_TTL_MS, windowDir } from './pairing.ts';

/**
 * Pairing the browser the installer opened (no code typed). The installer asks `approvals installer-link` for a one-time
 * link (`#pair=<token>`, the token only in the URL fragment), opens it, and waits with `approvals pair --installer <id>`.
 * The page posts its pair request with the token; the window server binds that request to the session (once). The
 * terminal then asks about that request alone, by the check text (the browser key's fingerprint) the page shows too.
 *
 * One session at a time, in `window/installer-pair/` (700). Every file has a single writer, so nothing races:
 * - `session.json` (CLI `installer-link`): `{id, tokenHash, createdAt, expiresAt}`; only the token's sha256 is kept.
 * - `seen` (CLI `pair --installer`): the time it last looked (it is still waiting).
 * - `bound.json` (window server): the request bound to the session, created exclusively: a second bind fails (single use).
 * - `state` (CLI `pair --installer`): asking | paired | refused | closed.
 */

/** The waiting terminal looks at least this often; older means it was closed. */
export const INSTALLER_ALIVE_MS = 15_000;

export const INSTALL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const INSTALL_ID_RE = /^[0-9a-f]{16}$/;

const STATES = ['asking', 'paired', 'refused', 'closed'] as const;
export type InstallerPairState = (typeof STATES)[number];
/** What the page hears about its own request. */
export type InstallerPairView = 'waiting' | 'asking' | 'paired' | 'refused' | 'none';

const SessionSchema = z.object({
  id: z.string().regex(INSTALL_ID_RE),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export type InstallerPairSession = z.infer<typeof SessionSchema>;

const BoundSchema = z.union([
  z.object({
    id: z.string().regex(INSTALL_ID_RE),
    code: z.string().regex(PAIR_CODE_RE),
    keyHash: z.string().regex(/^[0-9a-f]{64}$/),
    at: z.number(),
  }),
  z.object({
    id: z.string().regex(INSTALL_ID_RE),
    known: z.literal(true),
    keyHash: z.string().regex(/^[0-9a-f]{64}$/),
    at: z.number(),
  }),
]);
export type InstallerPairBound = z.infer<typeof BoundSchema>;

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

export class InstallerPairStore {
  readonly dir: string;

  constructor(
    policyRoot: string,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = join(windowDir(policyRoot), 'installer-pair');
  }

  private file(name: string): string {
    return join(this.dir, name);
  }

  private read(name: string): string | null {
    try {
      return readFileSync(this.file(name), 'utf8');
    } catch {
      return null;
    }
  }

  /** A new session (any older one is gone): the id the CLI waits with and the link the installer opens. */
  start(port: number): { id: string; token: string; url: string; expiresAt: number } {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const id = randomBytes(8).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const at = this.now();
    const s: InstallerPairSession = {
      id,
      tokenHash: sha256(token).toString('hex'),
      createdAt: at,
      expiresAt: at + PENDING_TTL_MS,
    };
    writeFileAtomic(this.file('session.json'), `${JSON.stringify(s)}\n`, 0o600);
    return { id, token, url: `http://127.0.0.1:${port}/#pair=${token}`, expiresAt: s.expiresAt };
  }

  /** The current session, or null when missing, unreadable or expired (an expired one is removed). */
  session(): InstallerPairSession | null {
    const raw = this.read('session.json');
    if (raw === null) return null;
    let s: InstallerPairSession | null = null;
    try {
      const r = SessionSchema.safeParse(JSON.parse(raw));
      s = r.success ? r.data : null;
    } catch {
      s = null;
    }
    if (!s || s.expiresAt <= this.now()) {
      rmSync(this.dir, { recursive: true, force: true });
      return null;
    }
    return s;
  }

  state(): InstallerPairState | null {
    const s = this.read('state')?.trim();
    return (STATES as readonly string[]).includes(s ?? '') ? (s as InstallerPairState) : null;
  }

  private seenRecently(): boolean {
    const t = Number(this.read('seen'));
    const n = this.now();
    return Number.isFinite(t) && t > 0 && n - t <= INSTALLER_ALIVE_MS && t <= n + 1000;
  }

  /** The terminal still waits or asks: a valid session, a recent look, and no final state. */
  live(): boolean {
    if (!this.session()) return false;
    const st = this.state();
    return (st === null || st === 'asking') && this.seenRecently();
  }

  /**
   * Binds one request to the session, once: `ok`; `used` when a request is already bound; `none` when the token is not
   * this live session's.
   */
  bind(
    token: unknown,
    what: { code: string; keyHash: string } | { known: true; keyHash: string },
  ): 'ok' | 'used' | 'none' {
    if (typeof token !== 'string' || !INSTALL_TOKEN_RE.test(token)) return 'none';
    const s = this.session();
    if (!s || !this.live()) return 'none';
    const given = sha256(token);
    const want = Buffer.from(s.tokenHash, 'hex');
    if (!timingSafeEqual(given, want)) return 'none';
    const rec: InstallerPairBound = { id: s.id, ...what, at: this.now() };
    try {
      writeFileSync(this.file('bound.json'), `${JSON.stringify(rec)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'used';
      throw err;
    }
    return 'ok';
  }

  /** The request bound to session `id`, or null. */
  bound(id: string): InstallerPairBound | null {
    const s = this.session();
    if (!s || s.id !== id) return null;
    const raw = this.read('bound.json');
    if (raw === null) return null;
    try {
      const r = BoundSchema.safeParse(JSON.parse(raw));
      return r.success && r.data.id === id ? r.data : null;
    } catch {
      return null;
    }
  }

  /** The waiting terminal says it is still there. */
  heartbeat(id: string): void {
    const s = this.session();
    if (!s || s.id !== id) return;
    writeFileAtomic(this.file('seen'), String(this.now()), 0o600);
  }

  setState(id: string, st: InstallerPairState): void {
    const s = this.session();
    if (!s || s.id !== id) return;
    writeFileAtomic(this.file('state'), st, 0o600);
  }

  /** What the page with request `code` hears: only the request bound to the current session gets more than `none`. */
  view(code: unknown): InstallerPairView {
    if (typeof code !== 'string' || !PAIR_CODE_RE.test(code)) return 'none';
    const s = this.session();
    if (!s) return 'none';
    const b = this.bound(s.id);
    if (!b || !('code' in b) || b.code !== code) return 'none';
    const st = this.state();
    if (st === 'paired' || st === 'refused') return st;
    if (st === 'closed' || !this.live()) return 'none';
    return st === 'asking' ? 'asking' : 'waiting';
  }
}
