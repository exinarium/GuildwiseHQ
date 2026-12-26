import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PasskeyAlgSchema } from '@aom/shared';
import { z } from 'zod';
import { assertNotAgentSession, checkSeal, keyLost, sealIfKeyed } from '../policy/integrity.ts';
import { writeFileAtomic } from '../policy/store.ts';
import { windowDir } from './pairing.ts';

/**
 * The approval passkey of this computer (GWP-249): a WebAuthn credential made on the runner's own page
 * (`http://localhost:<port>`), kept only here as a trusted approver of held items on the local Approvals page.
 *
 * This is NOT `policy.json` `passkeys[]` (the Desk path, limited to the GWP-31 kinds) and never leaves this computer:
 * `window/passkeys.json` is sealed like `window/devices.json`, and a file without a good seal trusts nothing.
 * A registration starts as `window/passkey-pending/<id>.json` made by `approvals passkey add` (the one-time token's
 * sha256 only; the token itself is in the printed link).
 */

export const LOCAL_PASSKEY_MAX = 5;
export const PASSKEY_PENDING_TTL_MS = 10 * 60_000;
export const PASSKEY_PENDING_MAX = 3;
export const LOCAL_RP_ID = 'localhost';

export const LocalPasskeySchema = z.object({
  credentialId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(1024),
  /** SPKI, base64. */
  publicKey: z.string().min(1).max(4096),
  alg: PasskeyAlgSchema,
  rpId: z.literal(LOCAL_RP_ID),
  /** Exactly `http://localhost:<port>` at creation. */
  origin: z.string().max(100),
  name: z.string().max(80),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().optional(),
  signCount: z.number().int().nonnegative().default(0),
  transports: z.array(z.string().max(20)).max(6).optional(),
});
export type LocalPasskey = z.infer<typeof LocalPasskeySchema>;
export const LocalPasskeysFileSchema = z.object({
  passkeys: z.array(LocalPasskeySchema).max(LOCAL_PASSKEY_MAX).default([]),
});

export type PendingReason = 'cancelled' | 'timed_out' | 'no_authenticator' | 'refused' | 'expired';

export const PendingPasskeySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/),
  userId: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/),
  name: z.string().max(80),
  createdAt: z.number(),
  expiresAt: z.number(),
  state: z.enum(['waiting', 'opened', 'done', 'failed']),
  reason: z.enum(['cancelled', 'timed_out', 'no_authenticator', 'refused', 'expired']).optional(),
  credentialId: z.string().max(1024).optional(),
});
export type PendingPasskey = z.infer<typeof PendingPasskeySchema>;

export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Strips control characters from a name that is shown on a page and in a terminal. */
const plain = (s: string): string =>
  s
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, 80);

export class LocalPasskeyStore {
  readonly dir: string;
  readonly pendingDir: string;
  readonly file: string;

  constructor(
    readonly policyRoot: string,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = windowDir(policyRoot);
    this.pendingDir = join(this.dir, 'passkey-pending');
    this.file = join(this.dir, 'passkeys.json');
  }

  // ------------------------------------------------------------ registered passkeys

  /** The registered passkeys. A file without a good seal (or one that does not parse) trusts nothing. */
  list(): LocalPasskey[] {
    try {
      const { check, body } = checkSeal(this.policyRoot, JSON.parse(readFileSync(this.file, 'utf8')));
      if (check !== 'ok' && check !== 'no_key') return [];
      if (check === 'no_key' && keyLost(this.policyRoot)) return [];
      const r = LocalPasskeysFileSchema.safeParse(body);
      return r.success ? r.data.passkeys : [];
    } catch {
      return [];
    }
  }

  get(credentialId: string): LocalPasskey | null {
    return this.list().find((p) => p.credentialId === credentialId) ?? null;
  }

  private write(passkeys: LocalPasskey[]): void {
    assertNotAgentSession();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(
      this.file,
      `${JSON.stringify(sealIfKeyed(this.policyRoot, { passkeys }), null, 2)}\n`,
      0o600,
    );
  }

  /** Adds one. Throws when the id is known or the limit is reached. */
  add(rec: LocalPasskey): void {
    const cur = this.list();
    if (cur.some((p) => p.credentialId === rec.credentialId))
      throw new Error('this passkey is already registered');
    if (cur.length >= LOCAL_PASSKEY_MAX)
      throw new Error(`at most ${LOCAL_PASSKEY_MAX} approval passkeys; remove one first`);
    this.write([...cur, LocalPasskeySchema.parse(rec)]);
  }

  /** Removes the passkey whose id starts with `idPrefix` (or every one). Returns those removed. */
  remove(idPrefix: string | 'all'): LocalPasskey[] {
    const cur = this.list();
    const gone =
      idPrefix === 'all'
        ? cur
        : cur.filter((p) => idPrefix.length > 0 && p.credentialId.startsWith(idPrefix));
    if (gone.length) this.write(cur.filter((p) => !gone.includes(p)));
    return gone;
  }

  /** Records a good assertion: the highest sign count and the time. */
  noteUse(credentialId: string, signCount: number): void {
    const cur = this.list();
    const at = new Date(this.now()).toISOString();
    this.write(
      cur.map((p) =>
        p.credentialId === credentialId
          ? { ...p, signCount: Math.max(p.signCount, signCount), lastUsedAt: at }
          : p,
      ),
    );
  }

  /** Forgets every passkey and every waiting registration (a moved port). */
  clear(): number {
    const n = this.list().length;
    this.write([]);
    rmSync(this.pendingDir, { recursive: true, force: true });
    return n;
  }

  // ------------------------------------------------------------ waiting registrations

  /** Valid, unexpired records, oldest first. Expired and unreadable files are removed. */
  pending(): PendingPasskey[] {
    let names: string[];
    try {
      names = readdirSync(this.pendingDir);
    } catch {
      return [];
    }
    const out: PendingPasskey[] = [];
    for (const n of names) {
      const file = join(this.pendingDir, n);
      const id = n.endsWith('.json') ? n.slice(0, -5) : '';
      let rec: PendingPasskey | null = null;
      try {
        const r = PendingPasskeySchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (r.success && r.data.id === id) rec = r.data;
      } catch {
        rec = null;
      }
      if (!rec) rmSync(file, { force: true });
      else if (rec.expiresAt <= this.now()) {
        // a finished record is kept for its CLI to read the result; a waiting one that ran out is removed
        if (rec.state === 'done' || rec.state === 'failed') out.push(rec);
        else rmSync(file, { force: true });
      } else out.push(rec);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  pendingById(id: string): PendingPasskey | null {
    return this.pending().find((p) => p.id === id) ?? null;
  }

  pendingByToken(token: unknown): PendingPasskey | null {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const h = tokenHash(token);
    return this.pending().find((p) => p.tokenHash === h) ?? null;
  }

  private writePending(rec: PendingPasskey): void {
    mkdirSync(this.pendingDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(this.pendingDir, `${rec.id}.json`), `${JSON.stringify(rec)}\n`, 0o600);
  }

  /** A new registration. Returns the record and the one-time token (not stored). At most 3 wait; the oldest is dropped. */
  addPending(name: string): { rec: PendingPasskey; token: string } {
    assertNotAgentSession();
    const cur = this.pending().filter((p) => p.state === 'waiting' || p.state === 'opened');
    while (cur.length >= PASSKEY_PENDING_MAX) {
      const old = cur.shift() as PendingPasskey;
      rmSync(join(this.pendingDir, `${old.id}.json`), { force: true });
    }
    const token = randomBytes(24).toString('base64url');
    const at = this.now();
    const rec: PendingPasskey = {
      id: randomBytes(16).toString('base64url'),
      tokenHash: tokenHash(token),
      challenge: randomBytes(32).toString('base64url'),
      userId: randomBytes(16).toString('base64url'),
      name: plain(name) || 'this computer',
      createdAt: at,
      expiresAt: at + PASSKEY_PENDING_TTL_MS,
      state: 'waiting',
    };
    this.writePending(rec);
    return { rec, token };
  }

  /** Sets the state of a record (the page process). */
  setPending(id: string, patch: Partial<Pick<PendingPasskey, 'state' | 'reason' | 'credentialId'>>): void {
    const rec = this.pendingById(id);
    if (!rec) return;
    this.writePending({ ...rec, ...patch });
  }
}
