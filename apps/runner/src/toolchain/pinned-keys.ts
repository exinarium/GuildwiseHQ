import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseMinisignPublicKey } from '@aom/shared';
import { z } from 'zod';
import { impliedHosts } from '../box/egress-allow.ts';

/**
 * The project's reviewed list of trusted signing keys for `aom fetch-pinned`. It lives in the project vault at
 * `<folder>/trust/pinned-keys.json`: the vault is read-only to every shift, and server-originated writes to `trust/` are held
 * for a local yes (policy/gate.ts). A list that does not parse is refused as a whole; no entry is skipped quietly.
 */

export const PINNED_KEYS_FILE = 'trust/pinned-keys.json';
const MAX_LIST_BYTES = 256 * 1024;

/** True when a vault path has a `trust` folder segment (any case, either slash): the pinned-key list lives there. */
export function isTrustPath(path: string): boolean {
  return path.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'trust');
}

/**
 * Wraps a shift's vault writer so no shift can write into a `trust/` folder: the pinned-key list is changed only by the
 * owner (a reviewed change), never by the shift that runs `aom fetch-pinned`.
 */
export function refuseTrustWrites<C extends { path: string }, R>(
  write: (cmd: C) => Promise<R>,
): (cmd: C) => Promise<R> {
  return (cmd) =>
    isTrustPath(cmd.path)
      ? Promise.reject(new Error('a shift cannot write into a trust/ folder of the vault'))
      : write(cmd);
}

export interface PinnedOptions {
  /** Test hook: a prefix and a URL may carry a port (the local test server). */
  allowPorts?: boolean;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/;

const prefixSchema = (o: PinnedOptions) =>
  z.string().superRefine((v, ctx) => {
    const bad = (m: string) => ctx.addIssue({ code: 'custom', message: m });
    if (!v.startsWith('https://') || !v.endsWith('/'))
      return bad(`prefix ${v}: must be https://<host>/<path>/`);
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return bad(`prefix ${v}: not a URL`);
    }
    if (u.username || u.password) return bad(`prefix ${v}: no user info`);
    if (u.search || u.hash || v.includes('?') || v.includes('#'))
      return bad(`prefix ${v}: no query or fragment`);
    if (!o.allowPorts && (u.port || /^https:\/\/[^/]*:/.test(v))) return bad(`prefix ${v}: no port`);
    if (u.hostname !== u.hostname.toLowerCase() || /[A-Z]/.test(v.slice(8).split('/')[0] ?? ''))
      return bad(`prefix ${v}: the host must be lower case`);
    if (rawPathUnsafe(v.slice(8 + (v.slice(8).split('/')[0]?.length ?? 0))))
      return bad(`prefix ${v}: unsafe path`);
    if (u.pathname !== v.slice(8 + (v.slice(8).split('/')[0]?.length ?? 0)))
      return bad(`prefix ${v}: not in canonical form`);
  });

const prefixesSchema = (o: PinnedOptions) => z.array(prefixSchema(o)).min(1).max(20);

const sourceSchema = z.string().max(300).optional();

const openpgpKey = (o: PinnedOptions) =>
  z
    .object({
      name: z.string().regex(NAME),
      type: z.literal('openpgp'),
      fingerprint: z
        .string()
        .transform((v) => v.replace(/\s+/g, '').toUpperCase())
        .pipe(z.string().regex(/^([0-9A-F]{40}|[0-9A-F]{64})$/, 'a 40 or 64 hex digit fingerprint')),
      keyArmored: z.string().max(200_000).optional(),
      keyUrl: z.string().startsWith('https://').max(500).optional(),
      prefixes: prefixesSchema(o),
      source: sourceSchema,
    })
    .strict()
    .refine((k) => (k.keyArmored === undefined) !== (k.keyUrl === undefined), {
      message: 'give exactly one of keyArmored and keyUrl',
    });

const minisignKey = (o: PinnedOptions) =>
  z
    .object({
      name: z.string().regex(NAME),
      type: z.literal('minisign'),
      keyId: z
        .string()
        .transform((v) => v.toUpperCase())
        .pipe(z.string().regex(/^[0-9A-F]{16}$/)),
      publicKey: z.string().max(500),
      prefixes: prefixesSchema(o),
      source: sourceSchema,
    })
    .strict()
    .refine((k) => parseMinisignPublicKey(k.publicKey.trim())?.keyId === k.keyId, {
      message: 'publicKey is not a minisign key with this keyId',
    });

const sourcesSchema = (o: PinnedOptions) =>
  z
    .array(
      z.object({ name: z.string().regex(NAME), prefixes: prefixesSchema(o), source: sourceSchema }).strict(),
    )
    .max(200)
    .default([]);

const listSchema = (o: PinnedOptions) =>
  z
    .object({
      version: z.literal(1),
      keys: z.array(z.discriminatedUnion('type', [openpgpKey(o), minisignKey(o)])).max(200),
      checksumSources: sourcesSchema(o),
      /** Prefixes a two-source fetch (`--mirror`) may read from; trusted for nothing else. */
      mirrorSources: sourcesSchema(o),
    })
    .strict()
    .superRefine((l, ctx) => {
      const seen = new Set<string>();
      for (const n of [
        ...l.keys.map((k) => k.name),
        ...l.checksumSources.map((c) => c.name),
        ...l.mirrorSources.map((c) => c.name),
      ]) {
        if (seen.has(n)) ctx.addIssue({ code: 'custom', message: `the name ${n} is used twice` });
        seen.add(n);
      }
    });

export type PinnedKey = z.infer<ReturnType<typeof openpgpKey>> | z.infer<ReturnType<typeof minisignKey>>;
export type PinnedOpenPgpKey = z.infer<ReturnType<typeof openpgpKey>>;
export type PinnedMinisignKey = z.infer<ReturnType<typeof minisignKey>>;
export interface ChecksumSource {
  name: string;
  prefixes: string[];
}
/** A `mirrorSources` entry: the same shape as a checksum source. */
export type MirrorSource = ChecksumSource;
export interface PinnedList {
  keys: PinnedKey[];
  checksumSources: ChecksumSource[];
  /** Optional in the file (defaults to none); used only by two-source fetches. */
  mirrorSources?: MirrorSource[];
}

export type PinnedLoad = { ok: true; list: PinnedList } | { ok: false; reason: string };

export function parsePinnedList(text: string, o: PinnedOptions = {}): PinnedLoad {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  const r = listSchema(o).safeParse(json);
  if (!r.success)
    return {
      ok: false,
      reason: r.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || 'file'}: ${i.message}`)
        .join('; '),
    };
  return {
    ok: true,
    list: {
      keys: r.data.keys,
      checksumSources: r.data.checksumSources,
      mirrorSources: r.data.mirrorSources,
    },
  };
}

/** Reads `<vaultDir>/<folder>/trust/pinned-keys.json`: a regular file, no link on the way, at most 256 KiB. */
export function loadPinnedKeys(vaultDir: string, folder: string, o: PinnedOptions = {}): PinnedLoad {
  const segs = [...folder.split('/'), ...PINNED_KEYS_FILE.split('/')].filter((x) => x !== '');
  if (segs.some((x) => x === '..' || x === '.'))
    return { ok: false, reason: 'the project folder is not a plain path' };
  let at = vaultDir;
  try {
    for (const seg of segs) {
      at = join(at, seg);
      if (lstatSync(at).isSymbolicLink()) return { ok: false, reason: `${at} is a symbolic link` };
    }
    const st = lstatSync(at);
    if (!st.isFile()) return { ok: false, reason: `${at} is not a regular file` };
    if (st.size > MAX_LIST_BYTES) return { ok: false, reason: `${at} is larger than 256 KiB` };
    return parsePinnedList(readFileSync(at, 'utf8'), o);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return {
        ok: false,
        reason: `the project has no pinned-key list (${folder}/${PINNED_KEYS_FILE} is missing in the project vault)`,
      };
    return {
      ok: false,
      reason: `could not read the list: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** True when the raw path holds `.`/`..` segments, a backslash, or an encoded dot, slash, backslash or NUL. */
function rawPathUnsafe(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/)[0] ?? '';
  if (path.includes('\\') || /%(2e|2f|5c|00)/i.test(path)) return true;
  return path.split('/').some((seg) => seg === '.' || seg === '..');
}

/** The URL as the trust rules see it, or a reason it is not acceptable at all. */
export function checkFetchUrl(
  raw: string,
  o: PinnedOptions = {},
): { ok: true; url: URL } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: `${raw.slice(0, 200)} is not a URL` };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: `only https URLs are accepted (${u.protocol}//)` };
  if (u.username || u.password) return { ok: false, reason: 'a URL with user info is refused' };
  if (u.port && !o.allowPorts) return { ok: false, reason: 'a URL with a port is refused' };
  if (u.search || u.hash || raw.includes('?') || raw.includes('#'))
    return { ok: false, reason: 'a URL with a query or a fragment is refused' };
  const afterHost = raw.replace(/^https:\/\/[^/]*/i, '');
  if (rawPathUnsafe(afterHost))
    return { ok: false, reason: 'the URL path holds dot segments or encoded separators' };
  return { ok: true, url: u };
}

/** True when `url` is a valid fetch URL below the prefix. */
export function covers(prefix: string, url: string, o: PinnedOptions = {}): boolean {
  const c = checkFetchUrl(url, o);
  if (!c.ok) return false;
  return `${c.url.origin}${c.url.pathname}`.startsWith(prefix);
}

export function keyCovers(key: { prefixes: readonly string[] }, url: string, o: PinnedOptions = {}): boolean {
  return key.prefixes.some((p) => covers(p, url, o));
}

/** The hosts the call's proxy may reach: every prefix and key URL of the list (+ GitHub's asset hosts for github.com). */
export function fetchAllowHosts(list: PinnedList): string[] {
  const hosts = new Set<string>();
  const add = (u: string) => {
    try {
      hosts.add(new URL(u).hostname.toLowerCase());
    } catch {
      /* the schema checked it */
    }
  };
  for (const k of list.keys) {
    k.prefixes.forEach(add);
    if (k.type === 'openpgp' && k.keyUrl) add(k.keyUrl);
  }
  for (const c of list.checksumSources) c.prefixes.forEach(add);
  const base = [...hosts];
  for (const h of impliedHosts(base)) hosts.add(h);
  return [...hosts];
}

function hostsOf(prefixes: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const p of prefixes) {
    try {
      hosts.add(new URL(p).hostname.toLowerCase());
    } catch {
      /* the schema checked it */
    }
  }
  return [...hosts];
}

/**
 * The hosts a two-source call's proxy may reach: {@link fetchAllowHosts} plus the hosts of the `mirrorSources` prefixes.
 * Used only for `--mirror` calls, so the signature and checksum modes keep exactly their own allow-list.
 */
export function mirrorAllowHosts(list: PinnedList): string[] {
  const hosts = new Set(fetchAllowHosts(list));
  const mirror = hostsOf((list.mirrorSources ?? []).flatMap((m) => m.prefixes));
  for (const h of mirror) hosts.add(h);
  for (const h of impliedHosts(mirror)) hosts.add(h);
  return [...hosts];
}

/** Every prefix of the list: key prefixes, `checksumSources` and `mirrorSources`. The two-source coverage check uses it. */
export function allPrefixes(list: PinnedList): string[] {
  return [
    ...list.keys.flatMap((k) => k.prefixes),
    ...list.checksumSources.flatMap((c) => c.prefixes),
    ...(list.mirrorSources ?? []).flatMap((m) => m.prefixes),
  ];
}

/** The pinned keys that may sign for `url`, optionally narrowed by `--key` (name, fingerprint or key id). */
export function pickKeys(
  list: PinnedList,
  urls: readonly string[],
  want: string | undefined,
  o: PinnedOptions = {},
): PinnedKey[] {
  const w = want?.replace(/\s+/g, '').toUpperCase();
  return list.keys.filter((k) => {
    if (!urls.every((u) => keyCovers(k, u, o))) return false;
    if (!want) return true;
    return k.name === want || (k.type === 'openpgp' ? k.fingerprint === w : k.keyId === w);
  });
}
