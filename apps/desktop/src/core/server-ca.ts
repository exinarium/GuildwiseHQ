import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** The certificate of a private authority: a few KB. Anything larger is not one. */
export const MAX_CA_FILE_BYTES = 64 * 1024;

export type CaRefusal = 'too-large' | 'private-key' | 'not-certificate' | 'several' | 'not-ca' | 'expired';

export interface CaInfo {
  /** The one certificate, normalised PEM (never the rest of the file the person chose). */
  pem: string;
  /** Who it belongs to: the common name, and the organization when there is one. */
  subject: string;
  /** ISO end date. */
  validTo: string;
  /** SHA-256 fingerprint, `AB:CD:…`. */
  fingerprint256: string;
}

export interface SavedCa {
  origin: string;
  /** The PEM file the installer's `--ca-file` reads. */
  file: string;
  subject: string;
  validTo: string;
  fingerprint256: string;
}

export type TlsFailure = 'untrusted' | 'hostname' | 'expired-cert';

/** https origins only (scheme, host, port as `URL.origin` has them); null for http: or a bad address. */
export function httpsOrigin(server: string): string | null {
  try {
    const u = new URL(server);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function subjectOf(x509: X509Certificate): string {
  const fields = new Map<string, string>();
  for (const line of x509.subject.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0 && !fields.has(line.slice(0, i))) fields.set(line.slice(0, i), line.slice(i + 1));
  }
  const cn = fields.get('CN');
  const o = fields.get('O');
  if (cn && o) return `${cn} (${o})`;
  return cn ?? o ?? x509.subject.replace(/\n/g, ', ');
}

function isDerPrivateKey(bytes: Uint8Array): boolean {
  const key = Buffer.from(bytes);
  for (const type of ['pkcs8', 'pkcs1', 'sec1'] as const) {
    try {
      createPrivateKey({ key, format: 'der', type });
      return true;
    } catch {
      // not this kind
    }
  }
  return false;
}

/**
 * Reads the file a person chose as a certificate authority. The checks run in this order and the first that fails is the
 * reason. Only the certificate itself is kept (`pem`), never the file's other bytes.
 */
export function readCaFile(
  bytes: Uint8Array,
  now: Date,
): { ok: true; ca: CaInfo } | { ok: false; reason: CaRefusal; validTo?: string } {
  if (bytes.length > MAX_CA_FILE_BYTES) return { ok: false, reason: 'too-large' };
  const text = Buffer.from(bytes).toString('latin1');
  if (PRIVATE_KEY.test(text)) return { ok: false, reason: 'private-key' };
  let x509: X509Certificate;
  if (text.includes('-----BEGIN')) {
    const blocks = text.match(CERT_BLOCK) ?? [];
    if (blocks.length === 0) return { ok: false, reason: 'not-certificate' };
    if (blocks.length > 1) return { ok: false, reason: 'several' };
    try {
      x509 = new X509Certificate(blocks[0] as string);
    } catch {
      return { ok: false, reason: 'not-certificate' };
    }
  } else {
    try {
      x509 = new X509Certificate(Buffer.from(bytes));
    } catch {
      return { ok: false, reason: isDerPrivateKey(bytes) ? 'private-key' : 'not-certificate' };
    }
  }
  if (x509.ca === false) return { ok: false, reason: 'not-ca' };
  const validTo = new Date(x509.validTo);
  if (validTo < now) return { ok: false, reason: 'expired', validTo: validTo.toISOString() };
  return {
    ok: true,
    ca: {
      pem: x509.toString(),
      subject: subjectOf(x509),
      validTo: validTo.toISOString(),
      fingerprint256: x509.fingerprint256,
    },
  };
}

export const isExpired = (ca: { validTo: string }, now: Date): boolean => new Date(ca.validTo) < now;

const UNTRUSTED_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
  'CERT_SIGNATURE_FAILURE',
]);

/** Sorts a connection error by its TLS code, walking `cause` (global fetch wraps it). Null for any other failure. */
export function tlsFailure(err: unknown): TlsFailure | null {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (UNTRUSTED_CODES.has(code)) return 'untrusted';
      if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'hostname';
      if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return 'expired-cert';
    }
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

const IndexSchema = z.object({
  version: z.literal(1),
  servers: z.record(
    z.string(),
    z.object({
      file: z.string().regex(/^[0-9a-f]{16}\.pem$/),
      subject: z.string(),
      validTo: z.string(),
      fingerprint256: z.string(),
      savedAt: z.string(),
    }),
  ),
});
type Index = z.infer<typeof IndexSchema>;

export interface CaStore {
  list(): SavedCa[];
  /** The saved CA with its PEM; null when none, or when the PEM is missing or is not the one the index names. */
  get(origin: string): (SavedCa & { pem: string }) | null;
  save(origin: string, ca: CaInfo): SavedCa;
  remove(origin: string): void;
}

/**
 * The saved CAs in `dir` (the app's own data folder, never the system's trust list): `servers.json` and one PEM per
 * origin, so removing one origin never touches another. Folder 0700, files 0600. A missing or unreadable index means
 * nothing is saved.
 */
export function caStore(dir: string): CaStore {
  const indexFile = join(dir, 'servers.json');
  const readIndex = (): Index => {
    try {
      const parsed = IndexSchema.safeParse(JSON.parse(readFileSync(indexFile, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch {
      // no file yet, or not JSON
    }
    return { version: 1, servers: {} };
  };
  const writeFile = (path: string, text: string): void => {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  };
  const saved = (origin: string, e: Index['servers'][string]): SavedCa => ({
    origin,
    file: join(dir, e.file),
    subject: e.subject,
    validTo: e.validTo,
    fingerprint256: e.fingerprint256,
  });
  return {
    list: () =>
      Object.entries(readIndex().servers)
        .map(([origin, e]) => saved(origin, e))
        .sort((a, b) => a.origin.localeCompare(b.origin)),
    get(origin) {
      const e = readIndex().servers[origin];
      if (!e) return null;
      try {
        const pem = readFileSync(join(dir, e.file), 'utf8');
        if (new X509Certificate(pem).fingerprint256 !== e.fingerprint256) return null;
        return { ...saved(origin, e), pem };
      } catch {
        return null;
      }
    },
    save(origin, ca) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const file = `${createHash('sha256').update(origin).digest('hex').slice(0, 16)}.pem`;
      writeFile(join(dir, file), ca.pem);
      const index = readIndex();
      const entry = {
        file,
        subject: ca.subject,
        validTo: ca.validTo,
        fingerprint256: ca.fingerprint256,
        savedAt: new Date().toISOString(),
      };
      index.servers[origin] = entry;
      writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`);
      return saved(origin, entry);
    },
    remove(origin) {
      const index = readIndex();
      const e = index.servers[origin];
      if (!e) return;
      delete index.servers[origin];
      writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`);
      rmSync(join(dir, e.file), { force: true });
    },
  };
}
