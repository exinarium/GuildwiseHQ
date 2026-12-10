import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  constants as fsc,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import { hostAllowed, startEgressProxy } from '../sandbox/egress-proxy.ts';
import { minisigKeyId, verifyMinisignFile } from '../update/minisign.ts';
import { PgpTool } from './pgp-verify.ts';
import {
  allPrefixes,
  checkFetchUrl,
  covers,
  fetchAllowHosts,
  mirrorAllowHosts,
  type PinnedKey,
  type PinnedList,
  type PinnedLoad,
  type PinnedOptions,
  pickKeys,
} from './pinned-keys.ts';

/**
 * `aom fetch-pinned`: the runner downloads one upstream file outside the shift's sandbox, through its own per-call egress proxy
 * (the allow-list is built only from the project's pinned-key list), checks it against a pinned signing key or the publisher's
 * checksum file, and reports its SHA-256. The file is only streamed, hashed and handed to `gpgv`/`node:crypto`: it is never
 * unpacked, executed or passed to an interpreter. No SHA-256 is reported on any failure (except a two-source mismatch, which
 * shows both differing digests as not usable). Two-source mode (`--mirror`) reports a digest that two listed hosts agree on;
 * it verifies nothing against a publisher key and pins nothing.
 */

export type FetchStatus = 'verification_failed' | 'download_failed' | 'refused';
export const EXIT: Record<'ok' | FetchStatus, 0 | 3 | 4 | 5> = {
  ok: 0,
  verification_failed: 3,
  download_failed: 4,
  refused: 5,
};

export class PinnedFetchError extends Error {
  constructor(
    readonly kind: 'refused' | 'download' | 'verify',
    message: string,
    readonly deskHint?: string,
  ) {
    super(message);
  }
}

export interface FetchRequest {
  url: string;
  sig?: string;
  key?: string;
  checksums?: string;
  checksumsSig?: string;
  name?: string;
  /** Two-source mode: the same file on a second listed host. */
  mirror?: string;
  out?: string;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface KeyRef {
  name: string;
  fingerprint?: string;
  keyId?: string;
}

export type FetchBody =
  | {
      ok: true;
      status: 'verified';
      exitCode: 0;
      file: { name: string; url: string; size: number; sha256: string };
      verification: {
        mode: 'signature' | 'checksum';
        format: 'openpgp' | 'minisign' | null;
        result: 'signature verified' | 'checksum matched';
        key?: KeyRef;
        signatureUrl?: string;
        checksumUrl?: string;
      };
      out?: string;
    }
  | {
      ok: true;
      /** Never 'verified': two hosts agreeing is not a publisher check, and nothing is pinned or marked verified. */
      status: 'sources_agree';
      exitCode: 0;
      file: { name: string; url: string; size: number; sha256: string };
      twoSource: TwoSource;
      out?: string;
    }
  | {
      ok: false;
      status: FetchStatus;
      exitCode: 3 | 4 | 5;
      reason: string;
      file: { name: string; url: string };
      key?: KeyRef;
      deskHint?: string;
      /** Two-source calls only. Digests appear only for a mismatch (both, labelled not usable). */
      twoSource?: TwoSource;
    };

/** One source of a two-source fetch. `size` and `sha256` are set only for a match or a mismatch. */
export interface SourceDigest {
  url: string;
  finalUrl?: string;
  size?: number;
  sha256?: string;
}

export interface TwoSource {
  outcome: 'match' | 'mismatch' | 'refused' | 'failed';
  sources: [SourceDigest, SourceDigest];
}

export interface FetchContext {
  list: PinnedLoad;
  /** `<data dir>/fetch-quarantine`: the runner-owned folder the per-call quarantine folders are made in. */
  quarantineRoot: string;
  limits: { maxBytes: number; timeoutMs: number };
  /** Folders `--out` may write below (the shift's own scratch and temp folders). */
  outDirs: string[];
  /** One call per shift at a time. */
  shiftKey: string;
  deps?: FetchDeps;
}

export interface FetchDeps {
  startProxy?: typeof startEgressProxy;
  /** Test hooks, passed to the proxy. */
  proxyHooks?: {
    resolve?: (host: string) => Promise<string>;
    allowPrivate?: boolean;
    allowedPorts?: number[];
  };
  /** Test hook: trust this CA for the upstream servers. */
  ca?: string | Buffer;
  pinned?: PinnedOptions;
  /** `null`: gpg is not installed. Absent: look for it. */
  pgp?: PgpTool | null;
  maxRedirects?: number;
  idleMs?: number;
}

const SMALL_MAX = 1024 * 1024;
const MAX_CONCURRENT = 2;
let running = 0;
const runningShifts = new Set<string>();

// ------------------------------------------------------------------------------------------------ the download

interface Fetched {
  path: string;
  size: number;
  sha256: string;
  sha512: string;
  blake2b512: Buffer;
  finalUrl: string;
}

/** One call's clock and open sockets: the deadline destroys all of them. */
class Budget {
  readonly sockets = new Set<Socket>();
  timedOut = false;
  private readonly timer: NodeJS.Timeout;
  constructor(
    readonly ms: number,
    readonly deadline = Date.now() + ms,
  ) {
    this.timer = setTimeout(() => {
      this.timedOut = true;
      for (const s of this.sockets) s.destroy(new Error('deadline'));
    }, ms);
    this.timer.unref();
  }
  track<T extends Socket>(s: T): T {
    this.sockets.add(s);
    if (this.timedOut) s.destroy();
    s.once('close', () => this.sockets.delete(s));
    return s;
  }
  stop(): void {
    clearTimeout(this.timer);
    for (const s of this.sockets) s.destroy();
  }
  fail(what: string): PinnedFetchError {
    return new PinnedFetchError(
      'download',
      this.timedOut ? `timed out after ${Math.round(this.ms / 1000)} s` : what,
    );
  }
}

interface Hop {
  socketPath: string;
  /** Test hook: a TCP proxy to connect to instead of the Unix socket. */
  endpoint?: { host: string; port: number };
  budget: Budget;
  ca?: string | Buffer;
  idleMs: number;
  /** The hosts a redirect target may name (the same list the egress proxy enforces). */
  allowHosts?: readonly string[];
}

/** A URL as shown in messages: origin and path only. A signed query is a credential and is never shown. */
function shown(u: URL): string {
  return `${u.origin}${u.pathname}`;
}

function tunnel(h: Hop, host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      ...(h.endpoint ? { host: h.endpoint.host, port: h.endpoint.port } : { socketPath: h.socketPath }),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}` },
    });
    req.on('connect', (res, socket) => {
      h.budget.track(socket);
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      if (res.statusCode === 403)
        reject(
          new PinnedFetchError('refused', `the host ${host} is not allowed by the runner's fetch rules`),
        );
      else
        reject(
          new PinnedFetchError('download', `could not reach ${host} (the proxy answered ${res.statusCode})`),
        );
    });
    req.on('response', (res) => {
      res.resume();
      reject(new PinnedFetchError('download', `the proxy refused the connection to ${host}`));
    });
    req.on('error', (err) =>
      reject(h.budget.fail(`could not reach the runner's egress proxy: ${err.message}`)),
    );
    req.end();
  });
}

/** One GET through the proxy; resolves with the response (not yet read). */
async function getOnce(h: Hop, url: URL): Promise<http.IncomingMessage> {
  const port = url.port ? Number(url.port) : 443;
  const raw = await tunnel(h, url.hostname, port);
  const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const t = tls.connect({
      socket: raw,
      servername: url.hostname,
      ALPNProtocols: ['http/1.1'],
      ...(h.ca ? { ca: h.ca } : {}),
    });
    h.budget.track(t);
    t.once('secureConnect', () => resolve(t));
    t.once('error', (err) => reject(h.budget.fail(`TLS to ${url.hostname} failed: ${err.message}`)));
  });
  secure.setTimeout(h.idleMs, () => secure.destroy(new Error('idle')));
  return new Promise((resolve, reject) => {
    const req = https.request({
      // no agent: the request then uses exactly this already-tunnelled, already-verified TLS socket (no DNS, no new connection)
      createConnection: () => secure,
      host: url.hostname,
      port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: { 'accept-encoding': 'identity', 'user-agent': 'guildwise-runner', host: url.host },
    });
    req.on('response', resolve);
    req.on('error', (err) =>
      reject(h.budget.fail(`the download from ${url.hostname} failed: ${err.message}`)),
    );
    req.end();
  });
}

/** HTTPS GET through the runner's per-call proxy, streamed to `dest` (mode 0600), hashed in the same pass. */
export async function proxiedDownload(
  url: string,
  dest: string,
  o: Hop & { maxBytes: number; maxRedirects?: number },
): Promise<Fetched> {
  let current = new URL(url);
  const max = o.maxRedirects ?? 5;
  for (let hop = 0; hop <= max; hop++) {
    const res = await getOnce(o, current);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      let next: URL;
      try {
        next = new URL(res.headers.location, current);
      } catch {
        throw new PinnedFetchError('download', `${current.hostname} sent a redirect to a bad address`);
      }
      if (next.protocol !== 'https:')
        throw new PinnedFetchError('refused', `${current.hostname} redirects to a non-https URL; refused`);
      if (next.username || next.password)
        throw new PinnedFetchError('refused', 'a redirect with user info is refused');
      if (o.allowHosts && !hostAllowed(next.hostname, o.allowHosts))
        throw new PinnedFetchError(
          'refused',
          `the host ${next.hostname} is not allowed by the runner's fetch rules`,
        );
      current = next;
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new PinnedFetchError(
        'download',
        `${current.hostname} answered HTTP ${status} for ${current.pathname}`,
      );
    }
    const enc = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
    if (enc !== 'identity') {
      res.resume();
      throw new PinnedFetchError('download', `unexpected content-encoding ${enc}`);
    }
    const len = Number(res.headers['content-length']);
    if (Number.isFinite(len) && len > o.maxBytes) {
      res.resume();
      throw new PinnedFetchError(
        'download',
        `the file is over the size limit (${len} > ${o.maxBytes} bytes)`,
      );
    }
    const h256 = createHash('sha256');
    const h512 = createHash('sha512');
    const hb = createHash('blake2b512');
    let size = 0;
    let over = false;
    const out = createWriteStream(dest, { flags: 'wx', mode: 0o600 });
    try {
      await pipeline(
        res,
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            size += chunk.length;
            if (size > o.maxBytes) {
              over = true;
              throw new Error('over the size limit');
            }
            h256.update(chunk);
            h512.update(chunk);
            hb.update(chunk);
            yield chunk;
          }
        },
        out,
      );
    } catch (err) {
      // pipeline rejects as soon as one stream fails, which can be before the file stream has opened and closed (it opens
      // with `wx` on its own schedule); wait for it, so the file is not created in the quarantine after it was removed.
      await new Promise<void>((done) => {
        if (out.closed) done();
        else {
          out.once('close', () => done());
          out.destroy();
        }
      });
      if (over)
        throw new PinnedFetchError(
          'download',
          `the file is over the size limit (more than ${o.maxBytes} bytes)`,
        );
      throw o.budget.fail(
        `the download was interrupted: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (Number.isFinite(len) && len !== size)
      throw new PinnedFetchError('download', 'the download ended before its announced length');
    return {
      path: dest,
      size,
      sha256: h256.digest('hex'),
      sha512: h512.digest('hex'),
      blake2b512: hb.digest(),
      finalUrl: shown(current),
    };
  }
  throw new PinnedFetchError('download', `more than ${max} redirects`);
}

// ------------------------------------------------------------------------------------------------ checksum file

export type ChecksumEntry =
  | { ok: true; algo: 'sha256' | 'sha512'; hex: string }
  | { ok: false; reason: string };

/**
 * The strict reading of a publisher's checksum file: the GNU form `<hex>  [*]<name>` and the BSD form
 * `SHA256 (<name>) = <hex>`. The name must equal `name` exactly. A bare hash line counts only for `<name>.sha256` / `.sha512`.
 */
export function strictChecksum(text: string, name: string, checksumUrl: string): ChecksumEntry {
  const found = new Map<string, 'sha256' | 'sha512'>();
  const add = (hex: string) => {
    const h = hex.toLowerCase();
    if (h.length === 64) found.set(h, 'sha256');
    else if (h.length === 128) found.set(h, 'sha512');
  };
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => l.trim() !== '');
  for (const line of lines) {
    const gnu = /^([0-9a-fA-F]{64}|[0-9a-fA-F]{128}) [ *](.+)$/.exec(line);
    if (gnu && gnu[2] === name) add(gnu[1] as string);
    const bsd = /^SHA(256|512) \((.+)\) = ([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.exec(line);
    if (bsd && bsd[2] === name) add(bsd[3] as string);
  }
  if (found.size === 0 && lines.length === 1) {
    let base = '';
    try {
      base = decodeURIComponent(basename(new URL(checksumUrl).pathname));
    } catch {
      /* no entry */
    }
    const bare = /^([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.exec((lines[0] as string).trim());
    if (bare && (base === `${name}.sha256` || base === `${name}.sha512`)) add(bare[1] as string);
  }
  if (found.size === 0) return { ok: false, reason: `no entry for ${name} in ${checksumUrl}` };
  if (found.size > 1) return { ok: false, reason: `${checksumUrl} lists ${name} with different hashes` };
  const [hex, algo] = [...found.entries()][0] as [string, 'sha256' | 'sha512'];
  return { ok: true, algo, hex };
}

// ------------------------------------------------------------------------------------------------ the call

const looksLikeKeyId = (s: string): boolean =>
  /^([0-9A-Fa-f]{40}|[0-9A-Fa-f]{64}|[0-9A-Fa-f]{16})$/.test(s.replace(/\s+/g, ''));

const fileName = (url: string): string => {
  try {
    return decodeURIComponent(basename(new URL(url).pathname)) || 'download';
  } catch {
    return 'download';
  }
};

const refusal = (reason: string, deskHint?: string): PinnedFetchError =>
  new PinnedFetchError('refused', reason, deskHint);

function deskHintFor(what: string, id: string | undefined, prefix: string): string {
  return (
    `Raise a Desk question (\`aom question --topic dependency\`) asking the owner to pin the ${what}` +
    `${id ? ` ${id}` : ' that signs this file'} for ${prefix} in the project's pinned-key list (trust/pinned-keys.json in the project vault). ` +
    `You cannot add it yourself.`
  );
}

function dirOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/[^/]*$/, '')}`;
  } catch {
    return url;
  }
}

function failBody(
  err: PinnedFetchError,
  file: { name: string; url: string },
  key?: KeyRef,
  twoSource?: TwoSource,
): FetchBody {
  const status: FetchStatus =
    err.kind === 'refused' ? 'refused' : err.kind === 'verify' ? 'verification_failed' : 'download_failed';
  return {
    ok: false,
    status,
    exitCode: EXIT[status] as 3 | 4 | 5,
    reason: err.message,
    file,
    ...(key ? { key } : {}),
    ...(err.deskHint ? { deskHint: err.deskHint } : {}),
    ...(twoSource ? { twoSource } : {}),
  };
}

/** The lower-case host name of a URL without a trailing dot ('' when it does not parse). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** A URL in its shown form (origin and path), or a shortened raw text when it does not parse. */
function urlShown(url: string): string {
  try {
    return shown(new URL(url));
  } catch {
    return String(url).slice(0, 500);
  }
}

/** Sweeps quarantine folders a crashed call left behind (older than one hour). */
export function sweepQuarantine(root: string, now = Date.now()): void {
  try {
    for (const e of readdirSync(root)) {
      if (!e.startsWith('q-')) continue;
      const p = join(root, e);
      try {
        if (now - statSync(p).mtimeMs > 3600_000) rmSync(p, { recursive: true, force: true });
      } catch {
        /* gone */
      }
    }
  } catch {
    /* no folder yet */
  }
}

/** The `--out` target: absolute, in a folder below one of the shift's own writable folders. Checked before any download. */
function checkOut(out: string, outDirs: readonly string[]): string {
  if (!isAbsolute(out)) throw refusal('--out must be an absolute path in your scratch or temp folder');
  let parent: string;
  try {
    parent = realpathSync(dirname(out));
  } catch {
    throw refusal(`--out: the folder ${dirname(out)} does not exist`);
  }
  const roots = outDirs.flatMap((d) => {
    try {
      return [realpathSync(d)];
    } catch {
      return [];
    }
  });
  if (!roots.some((r) => parent === r || parent.startsWith(r + sep)))
    throw refusal('--out must be a file in your scratch folder or temp folder');
  const target = join(parent, basename(out));
  if (basename(out) === '' || basename(out) === '..' || basename(out) === '.')
    throw refusal('--out is not a file name');
  return target;
}

/** Copies the verified file to `--out`: a new file (never an existing one, never through a link), mode 0644, no execute bit. */
async function copyOutDone(from: string, target: string): Promise<void> {
  let fd: number;
  try {
    fd = openSync(target, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o644);
  } catch (err) {
    throw refusal(
      `--out: could not create ${target} (${(err as NodeJS.ErrnoException).code ?? 'error'}); it must not exist yet`,
    );
  }
  await pipeline(createReadStream(from), createWriteStream(target, { fd, autoClose: true }));
}

export async function fetchPinned(req: FetchRequest, ctx: FetchContext): Promise<FetchBody> {
  const fileRef = { name: req.name ?? fileName(req.url ?? ''), url: String(req.url ?? '').slice(0, 500) };
  let keyRef: KeyRef | undefined;
  let acquired = false;
  let quarantine: string | undefined;
  let proxy: { close(): Promise<void> } | undefined;
  let budget: Budget | undefined;
  let mismatch: [SourceDigest, SourceDigest] | undefined;
  try {
    if (running >= MAX_CONCURRENT || runningShifts.has(ctx.shiftKey))
      throw new PinnedFetchError('download', 'another fetch is running; try again when it ends');
    running++;
    runningShifts.add(ctx.shiftKey);
    acquired = true;
    const d = ctx.deps ?? {};
    const po: PinnedOptions = d.pinned ?? {};

    // ---- the request
    if (!req.url)
      throw refusal('usage: aom fetch-pinned --url <https file URL> (--sig <URL> | --checksums <URL>)');
    if (req.mirror) {
      if (req.sig || req.checksums)
        throw refusal(
          'give exactly one of --sig (a detached signature), --checksums (a publisher checksum file) or --mirror (the same file on a second host)',
        );
      if (req.key || req.checksumsSig) throw refusal('--key and --checksums-sig are not used with --mirror');
    }
    const mode = req.sig ? 'signature' : req.checksums ? 'checksum' : req.mirror ? 'two-source' : undefined;
    if (!mode || (req.sig && req.checksums))
      throw refusal(
        'give exactly one of --sig (a detached signature) or --checksums (a publisher checksum file)',
      );
    if (req.checksumsSig && !req.checksums) throw refusal('--checksums-sig needs --checksums');
    if (req.name !== undefined && (!req.checksums || req.name === '' || /[/\\]/.test(req.name)))
      throw refusal('--name is the file name inside the checksum file');
    const urls = [req.url, req.sig, req.checksums, req.checksumsSig, req.mirror || undefined].filter(
      (u): u is string => typeof u === 'string',
    );
    for (const u of urls) {
      const c = checkFetchUrl(u, po);
      if (!c.ok) throw refusal(`${c.reason}: ${u.slice(0, 200)}`);
    }
    const name = req.name ?? fileName(req.url);
    fileRef.name = name;
    const target = req.out ? checkOut(req.out, ctx.outDirs) : undefined;
    if (!ctx.list.ok)
      throw refusal(`the pinned-key list cannot be used: ${ctx.list.reason}; ask the owner to fix it`);
    const list: PinnedList = ctx.list.list;

    // ---- which key may vouch for this
    const sigUrl = req.sig ?? req.checksumsSig;
    let key: PinnedKey | undefined;
    let format: 'openpgp' | 'minisign' | null = null;
    if (sigUrl) {
      const ext = /\.(asc|sig|gpg|minisig)$/i.exec(new URL(sigUrl).pathname)?.[1]?.toLowerCase();
      if (!ext) throw refusal('the signature URL must end in .asc, .sig, .gpg or .minisig');
      format = ext === 'minisig' ? 'minisign' : 'openpgp';
      const covered = (req.sig ? [req.url, sigUrl] : [req.checksums as string, sigUrl, req.url]) as string[];
      const all = pickKeys(list, covered, req.key, po).filter((k) => k.type === format);
      if (all.length === 0) {
        const needed =
          req.key && looksLikeKeyId(req.key) ? req.key.replace(/\s+/g, '').toUpperCase() : undefined;
        throw refusal(
          `no pinned ${format === 'minisign' ? 'minisign' : 'OpenPGP'} key${req.key ? ` matching ${req.key}` : ''} may sign for ${req.url}`,
          deskHintFor(format === 'minisign' ? 'minisign key' : 'OpenPGP key', needed, dirOf(req.url)),
        );
      }
      if (all.length > 1)
        throw refusal(
          `several pinned keys may sign for ${req.url} (${all.map((k) => k.name).join(', ')}); name one with --key`,
        );
      key = all[0] as PinnedKey;
      keyRef =
        key.type === 'openpgp'
          ? { name: key.name, fingerprint: key.fingerprint }
          : { name: key.name, keyId: key.keyId };
    } else if (mode === 'two-source') {
      const mirror = req.mirror as string;
      const hostA = hostOf(req.url);
      const hostB = hostOf(mirror);
      if (hostA === hostB)
        throw refusal(
          `--url and --mirror are on the same host ${hostA}; two-source needs two different hosts`,
        );
      const allowed = mirrorAllowHosts(list);
      const prefixes = allPrefixes(list);
      for (const u of [req.url, mirror]) {
        if (!prefixes.some((p) => covers(p, u, po)) || !hostAllowed(hostOf(u), allowed))
          throw refusal(
            `${shown(new URL(u))} is not under a prefix of the project's pinned-key list`,
            `Raise a Desk question (\`aom question --topic dependency\`) asking the owner to list ${dirOf(u)} under mirrorSources in the project's pinned-key list (trust/pinned-keys.json in the project vault). You cannot add it yourself.`,
          );
      }
      if (fileName(req.url) !== fileName(mirror))
        throw refusal(
          `--url and --mirror must name the same file (${fileName(req.url)} and ${fileName(mirror)})`,
        );
    } else {
      const src = list.checksumSources.find(
        (c) =>
          c.prefixes.some((p) => covers(p, req.checksums as string, po)) &&
          c.prefixes.some((p) => covers(p, req.url, po)),
      );
      if (!src)
        throw refusal(
          `${req.checksums} and ${req.url} are not both under one trusted checksum source of the pinned-key list; use --checksums-sig with a pinned key, or ask the owner to list the source`,
          `Raise a Desk question (\`aom question --topic dependency\`) asking the owner to add a checksum source or a signing key for ${dirOf(req.url)} to the project's pinned-key list. You cannot add it yourself.`,
        );
    }

    // ---- the OpenPGP tools, before any download
    let pgp: PgpTool | null | undefined;
    if (format === 'openpgp') {
      pgp = d.pgp === undefined ? PgpTool.discover() : d.pgp;
      if (!pgp)
        throw refusal(
          'OpenPGP checks need gpg and gpgv on this computer (Linux: apt install gnupg gpgv; macOS: brew install gnupg); ask the owner or DevOps',
        );
    }

    // ---- the quarantine and this call's own egress proxy
    mkdirSync(ctx.quarantineRoot, { recursive: true, mode: 0o700 });
    quarantine = mkdtempSync(join(ctx.quarantineRoot, 'q-'));
    const q = quarantine;
    mkdirSync(join(q, 'gnupg'), { mode: 0o700 });
    const socketPath = join(q, 'egress.sock');
    const allowedFetchHosts = mode === 'two-source' ? mirrorAllowHosts(list) : fetchAllowHosts(list);
    proxy = await (d.startProxy ?? startEgressProxy)({
      socketPath,
      allowedHosts: allowedFetchHosts,
      allowedPorts: d.proxyHooks?.allowedPorts ?? [443],
      ...(d.proxyHooks?.resolve ? { resolve: d.proxyHooks.resolve } : {}),
      ...(d.proxyHooks?.allowPrivate ? { allowPrivate: true } : {}),
    });
    budget = new Budget(Math.max(1000, ctx.limits.timeoutMs));
    const endpoint = (proxy as { endpoint?: { host: string; port: number } }).endpoint;
    const hop: Hop = {
      socketPath,
      allowHosts: allowedFetchHosts,
      budget,
      ...(endpoint ? { endpoint } : {}),
      ...(d.ca ? { ca: d.ca } : {}),
      idleMs: d.idleMs ?? 30_000,
    };
    const small = (u: string, f: string) =>
      proxiedDownload(u, join(q, f), {
        ...hop,
        maxBytes: SMALL_MAX,
        ...(d.maxRedirects ? { maxRedirects: d.maxRedirects } : {}),
      });
    const maxBytes = ctx.limits.maxBytes;

    // ---- two-source: the same file from two listed hosts, one after the other under the one budget
    if (mode === 'two-source') {
      const mirror = req.mirror as string;
      const redirects = d.maxRedirects ? { maxRedirects: d.maxRedirects } : {};
      const a = await proxiedDownload(req.url, join(q, 'file.bin'), { ...hop, maxBytes, ...redirects });
      const b = await proxiedDownload(mirror, join(q, 'mirror.bin'), { ...hop, maxBytes, ...redirects });
      const finalA = hostOf(a.finalUrl);
      const finalB = hostOf(b.finalUrl);
      if (finalA === finalB)
        throw refusal(`both downloads ended at ${finalA} (a redirect); that is one source, not two`);
      const sources: [SourceDigest, SourceDigest] = [
        { url: shown(new URL(req.url)), finalUrl: a.finalUrl, size: a.size, sha256: a.sha256 },
        { url: shown(new URL(mirror)), finalUrl: b.finalUrl, size: b.size, sha256: b.sha256 },
      ];
      if (a.sha256 !== b.sha256 || a.size !== b.size) {
        mismatch = sources;
        throw new PinnedFetchError(
          'verify',
          `the two sources differ: ${sources[0].url} has sha256 ${a.sha256} (${a.size} bytes), ${sources[1].url} has sha256 ${b.sha256} (${b.size} bytes); neither digest is usable`,
        );
      }
      if (target) await copyOutDone(a.path, target);
      return {
        ok: true,
        status: 'sources_agree',
        exitCode: 0,
        file: { name, url: req.url, size: a.size, sha256: a.sha256 },
        twoSource: { outcome: 'match', sources },
        ...(target ? { out: target } : {}),
      };
    }

    // ---- the file
    const file = await proxiedDownload(req.url, join(q, 'file.bin'), {
      ...hop,
      maxBytes,
      ...(d.maxRedirects ? { maxRedirects: d.maxRedirects } : {}),
    });

    let result: 'signature verified' | 'checksum matched';
    let checksumUrl: string | undefined;
    let signatureUrl: string | undefined;

    if (req.checksums) {
      checksumUrl = req.checksums;
      const sums = await small(req.checksums, 'sums.txt');
      if (req.checksumsSig) {
        signatureUrl = req.checksumsSig;
        const sig = await small(req.checksumsSig, 'sums.sig');
        await verifySignature({
          key: key as PinnedKey,
          format,
          q,
          pgp: pgp ?? null,
          d,
          signed: sums,
          sig,
          hop,
          small,
        });
        result = 'signature verified';
      } else result = 'checksum matched';
      const entry = strictChecksum(readFileSync(sums.path, 'utf8'), name, req.checksums);
      if (!entry.ok) throw new PinnedFetchError('verify', entry.reason);
      const have = entry.algo === 'sha256' ? file.sha256 : file.sha512;
      if (have !== entry.hex)
        throw new PinnedFetchError(
          'verify',
          `checksum mismatch: ${name} does not match its entry in ${req.checksums}`,
        );
      // a signed checksum file is a checksum check whose list is signed
      if (req.checksumsSig) result = 'signature verified';
    } else {
      signatureUrl = req.sig as string;
      const sig = await small(signatureUrl, 'file.sig');
      await verifySignature({
        key: key as PinnedKey,
        format,
        q,
        pgp: pgp ?? null,
        d,
        signed: file,
        sig,
        hop,
        small,
      });
      result = 'signature verified';
    }

    if (target) await copyOutDone(file.path, target);
    const body: FetchBody = {
      ok: true,
      status: 'verified',
      exitCode: 0,
      file: { name, url: req.url, size: file.size, sha256: file.sha256 },
      verification: {
        mode: req.sig ? 'signature' : 'checksum',
        format,
        result,
        ...(keyRef && result === 'signature verified' ? { key: keyRef } : {}),
        ...(signatureUrl ? { signatureUrl } : {}),
        ...(checksumUrl ? { checksumUrl } : {}),
      },
      ...(target ? { out: target } : {}),
    };
    return body;
  } catch (err) {
    const e =
      err instanceof PinnedFetchError
        ? err
        : new PinnedFetchError(
            'download',
            `unexpected error: ${err instanceof Error ? err.message : String(err)}`,
          );
    const twoSource: TwoSource | undefined = req.mirror
      ? mismatch
        ? { outcome: 'mismatch', sources: mismatch }
        : {
            outcome: e.kind === 'refused' ? 'refused' : 'failed',
            sources: [{ url: urlShown(req.url) }, { url: urlShown(req.mirror) }],
          }
      : undefined;
    return failBody(e, fileRef, keyRef, twoSource);
  } finally {
    budget?.stop();
    await proxy?.close().catch(() => undefined);
    if (quarantine) rmSync(quarantine, { recursive: true, force: true });
    if (acquired) {
      running--;
      runningShifts.delete(ctx.shiftKey);
    }
  }
}

interface SigJob {
  key: PinnedKey;
  format: 'openpgp' | 'minisign' | null;
  q: string;
  pgp: PgpTool | null;
  d: FetchDeps;
  signed: Fetched;
  sig: Fetched;
  hop: Hop;
  small: (u: string, f: string) => Promise<Fetched>;
}

async function verifySignature(j: SigJob): Promise<void> {
  const { key } = j;
  if (key.type === 'minisign') {
    const text = readFileSync(j.sig.path, 'utf8');
    const id = minisigKeyId(text);
    if (id && id !== key.keyId)
      throw new PinnedFetchError(
        'verify',
        `signed by minisign key ${id}, not by the pinned key ${key.name} (${key.keyId})`,
      );
    const r = verifyMinisignFile(
      {
        blake2b512: j.signed.blake2b512,
        readWhole: () => (j.signed.size > 64 * 1024 * 1024 ? null : readFileSync(j.signed.path)),
      },
      text,
      key.publicKey,
    );
    if (!r.ok) throw new PinnedFetchError('verify', r.reason);
    return;
  }
  const pgp = j.pgp as PgpTool;
  const keyFile = join(j.q, 'key.asc');
  if (key.keyArmored !== undefined) {
    writeFileSync(keyFile, key.keyArmored, { mode: 0o600 });
  } else {
    await j.small(key.keyUrl as string, 'key.asc');
  }
  const info = await pgp.inspectKey(j.q, keyFile);
  if (!info.ok) throw new PinnedFetchError('verify', info.reason);
  if (info.fingerprints.length !== 1)
    throw new PinnedFetchError(
      'verify',
      `the key material for ${key.name} holds ${info.fingerprints.length} keys, expected exactly one`,
    );
  if (info.fingerprints[0] !== key.fingerprint)
    throw new PinnedFetchError(
      'verify',
      `the key material for ${key.name} has the fingerprint ${info.fingerprints[0]}, not the pinned ${key.fingerprint}`,
    );
  if (info.revoked) throw new PinnedFetchError('verify', `the pinned key ${key.name} has been revoked`);
  const ring = await pgp.makeKeyring(j.q, keyFile);
  if (!ring.ok) throw new PinnedFetchError('verify', ring.reason);
  const out = await pgp.verify(j.q, ring.keyring, j.sig.path, j.signed.path, key.fingerprint);
  if (out.kind === 'good') return;
  throw new PinnedFetchError('verify', out.reason);
}

/** `aom fetch-pinned` is for builder card shifts and DevOps shifts (in the box and outside it). */
export function mayFetchPinned(msg: {
  kind: string;
  agent: { isDevops?: boolean | undefined; roleKey: string };
}): boolean {
  return msg.agent.isDevops === true || (msg.kind === 'card' && msg.agent.roleKey === 'builder');
}

/** The card note and the log line of one call: where a pin in a Dockerfile or lock file came from. */
export function fetchNote(body: FetchBody): string {
  if (body.status === 'sources_agree') {
    const [a, b] = body.twoSource.sources;
    return `Two-source fetch of ${body.file.name}: ${a.url} and ${b.url} agree (final hosts ${hostOf(a.finalUrl ?? a.url)}, ${hostOf(b.finalUrl ?? b.url)}), sha256 ${body.file.sha256}, ${body.file.size} bytes. Nothing was pinned: a person approves the pin in this thread.`;
  }
  if (!body.ok && body.twoSource) {
    const [a, b] = body.twoSource.sources;
    if (body.twoSource.outcome === 'mismatch')
      return `Two-source fetch of ${body.file.name} FAILED (the sources differ): ${a.url} sha256 ${a.sha256} (${a.size} bytes); ${b.url} sha256 ${b.sha256} (${b.size} bytes). Neither digest is usable.`;
    return `Two-source fetch of ${a.url} and ${b.url} FAILED (${body.status.replace('_', ' ')}): ${body.reason}`;
  }
  const key = body.ok ? body.verification.key : body.key;
  const keyText = key ? `${key.name} (${key.fingerprint ?? key.keyId ?? ''})` : '';
  if (!body.ok) return `Fetch of ${body.file.url} FAILED (${body.status.replace('_', ' ')}): ${body.reason}`;
  const v = body.verification;
  return `Fetched and checked ${body.file.url}: ${v.result}${keyText && v.key ? ` with ${keyText}` : ''}${v.checksumUrl ? ` against ${v.checksumUrl}` : ''}, sha256 ${body.file.sha256}, ${body.file.size} bytes.`;
}
