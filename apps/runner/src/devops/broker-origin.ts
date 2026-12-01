import { lookup as dnsLookup } from 'node:dns/promises';
import { lstatSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { classifyIp } from '@aom/shared';
import { git } from '../git/git.ts';

/**
 * The checks behind `aom git fetch|push --repo <dir>` of a DevOps shift (the runner runs git there, outside the box).
 * Everything here reads the clone's own configuration file with includes off and never asks git for "the" origin
 * (`remote get-url` follows `url.*.insteadOf`), and every function is pure over its input where it can be, so each
 * refusal is a unit test with no git network call.
 */

export interface RawConfig {
  /** `[key, value]` as `git config --list -z` prints them: section and name lower case, the subsection as written. */
  entries: Array<[string, string]>;
  /** The one `remote.origin.url`, exactly as written in the file. */
  origin: string;
  /** The root of the clone (the folder of the common `.git`), the unit of the runner's lock. */
  cloneRoot: string;
}

const CONFIG_MAX_BYTES = 256 * 1024;

/** One config file as `[key, value]` pairs (git itself parses it: no includes, no rewriting), or a refusal. */
async function readConfigFile(
  dir: string,
  file: string,
): Promise<Array<[string, string]> | { error: string }> {
  const unsafe = { error: "the clone's configuration could not be read safely" };
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > CONFIG_MAX_BYTES) return unsafe;
  } catch {
    return unsafe;
  }
  const r = await git(dir, ['config', '--no-includes', '--file', file, '--list', '-z']);
  if (r.exitCode !== 0) return unsafe;
  const out: Array<[string, string]> = [];
  for (const rec of r.stdout.split('\0')) {
    if (!rec) continue;
    const nl = rec.indexOf('\n');
    // a key with no value (`[core] bare` style) has no newline: its value is empty
    out.push(nl < 0 ? [rec, ''] : [rec.slice(0, nl), rec.slice(nl + 1)]);
  }
  return out;
}

/**
 * The raw local configuration of the clone `dir` belongs to: the common `config` (and `config.worktree` when the clone
 * enables it), each read as a single file without includes. `remote.origin.url` must occur exactly once.
 */
export async function readCloneConfig(dir: string): Promise<RawConfig | { error: string }> {
  const r = await git(dir, ['rev-parse', '--git-dir', '--git-common-dir']);
  const [gitDirRaw, commonRaw] = r.stdout.split('\n').map((l) => l.trim());
  if (r.exitCode !== 0 || !gitDirRaw || !commonRaw) return { error: `${dir} is not a git clone` };
  const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(dir, gitDirRaw);
  const common = isAbsolute(commonRaw) ? commonRaw : resolve(dir, commonRaw);
  const main = await readConfigFile(dir, `${common}/config`);
  if ('error' in main) return main;
  let entries = main;
  if (main.some(([k, v]) => k === 'extensions.worktreeconfig' && /^(true|yes|on|1)$/i.test(v))) {
    const wt = await readConfigFile(dir, `${gitDir}/config.worktree`);
    if ('error' in wt) return wt;
    entries = [...main, ...wt];
  }
  const origins = entries.filter(([k]) => k === 'remote.origin.url');
  if (origins.length === 0) return { error: `${dir} has no origin` };
  if (origins.length > 1) return { error: "the clone's configuration names more than one origin url" };
  const cloneRoot = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : common;
  return { entries, origin: origins[0]?.[1] ?? '', cloneRoot };
}

export interface ParsedOrigin {
  scheme: 'ssh' | 'https' | 'http' | 'git';
  user?: string;
  host: string;
  port: number;
  path: string;
}

const DEFAULT_PORT: Record<ParsedOrigin['scheme'], number> = { ssh: 22, https: 443, http: 80, git: 9418 };
const SCHEME_OF: Record<string, ParsedOrigin['scheme']> = {
  ssh: 'ssh',
  'git+ssh': 'ssh',
  'ssh+git': 'ssh',
  https: 'https',
  http: 'http',
  git: 'git',
};

/** Path comparison form: no leading or trailing slash, no `.git`. The case is kept. */
const normalizePath = (p: string): string =>
  p
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');

function hostOf(raw: string): string | { error: string } {
  let h = raw;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  h = h.toLowerCase().replace(/\.$/, '');
  if (!h) return { error: 'the origin has no host' };
  if (h.includes('%')) return { error: 'the origin host has a zone id' };
  // IPv6 literals hold only hex digits, colons and dots; names hold letters, digits, dots, dashes and underscores
  if (h.includes(':')) return /^[0-9a-f:.]+$/.test(h) ? h : { error: 'the origin host is not valid' };
  if (!/^[a-z0-9._-]+$/.test(h) || h.startsWith('-')) return { error: 'the origin host is not valid' };
  // ssh and libc may read a leading zero as octal, so the address would not be the one that is classified
  if (/^\d+(\.\d+){3}$/.test(h) && h.split('.').some((o) => o.length > 1 && o.startsWith('0')))
    return { error: 'the origin host is an IPv4 address with a leading zero' };
  return h;
}

/**
 * The scheme, user, host, port and path of an origin url as written, or `{ local: true }` for a local path, `file://` and
 * `<transport>::` form, or the reason it is refused (a password in the url, an odd host, an unknown scheme).
 */
export function parseOrigin(raw: string): ParsedOrigin | { local: true } | { error: string } {
  const url = raw.trim();
  if (!url) return { error: 'the origin url is empty' };
  if (/^[a-z][a-z0-9+.-]*::/i.test(url)) return { local: true };
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
  let scheme: ParsedOrigin['scheme'];
  let authority: string;
  let path: string;
  if (m) {
    const name = (m[1] ?? '').toLowerCase();
    if (name === 'file') return { local: true };
    const sc = SCHEME_OF[name];
    if (!sc) return { error: `the origin scheme ${name} is not one the broker serves` };
    scheme = sc;
    const rest = m[2] ?? '';
    const slash = rest.indexOf('/');
    authority = slash < 0 ? rest : rest.slice(0, slash);
    path = slash < 0 ? '' : rest.slice(slash);
  } else {
    // scp form: `[user@]host:path`, where nothing before the first colon is a slash
    if (url.startsWith('/') || url.startsWith('.') || url.startsWith('~')) return { local: true };
    const colon = url.indexOf(':');
    if (colon < 0 || url.slice(0, colon).includes('/')) return { local: true };
    scheme = 'ssh';
    const left = url.slice(0, colon);
    // `[::1]:path` and `user@[fd00::1]:path` keep the colons inside the brackets
    const bracket = /^((?:[^@[\]]*@)?\[[^\]]*\]):(.*)$/.exec(url);
    authority = bracket ? (bracket[1] ?? left) : left;
    path = bracket ? (bracket[2] ?? '') : url.slice(colon + 1);
  }
  const at = authority.lastIndexOf('@');
  const userinfo = at < 0 ? '' : authority.slice(0, at);
  let hostport = at < 0 ? authority : authority.slice(at + 1);
  if (userinfo.includes(':')) return { error: 'the origin url carries a password' };
  let port = DEFAULT_PORT[scheme];
  if (m) {
    const pm = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(hostport);
    if (!pm) return { error: 'the origin host is not valid' };
    hostport = pm[1] ?? '';
    if (pm[2]) {
      const n = Number(pm[2]);
      if (!Number.isInteger(n) || n < 1 || n > 65535) return { error: 'the origin port is not valid' };
      port = n;
    }
  }
  const host = hostOf(hostport);
  if (typeof host !== 'string') return host;
  if (userinfo && !/^[A-Za-z0-9._~+-]+$/.test(userinfo)) return { error: 'the origin user is not valid' };
  return { scheme, ...(userinfo ? { user: userinfo } : {}), host, port, path: normalizePath(path) };
}

export type OriginClass = 'public' | 'private' | 'loopback' | 'forbidden';
const RANK: Record<OriginClass, number> = { public: 0, private: 1, loopback: 2, forbidden: 3 };
export type HostLookup = (host: string) => Promise<string[]>;

const dnsLookupAll: HostLookup = async (host) => {
  const found = await Promise.race([
    dnsLookup(host, { all: true, verbatim: true }),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('lookup timed out')), 5000).unref()),
  ]);
  return found.map((a) => a.address);
};

/**
 * The class of an origin host: an IP literal by its own class, `localhost` and `*.localhost` as loopback, any other name
 * by every address it resolves to (the worst class wins). A name that does not resolve is a refusal.
 */
export async function classifyOriginHost(
  host: string,
  lookup: HostLookup = dnsLookupAll,
): Promise<OriginClass | { error: string }> {
  const ip = classifyIp(host);
  if (ip) return ip;
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  let addrs: string[];
  try {
    addrs = await lookup(host);
  } catch {
    return { error: `the origin host ${host} did not resolve` };
  }
  if (addrs.length === 0) return { error: `the origin host ${host} did not resolve` };
  let worst: OriginClass = 'public';
  for (const a of addrs) {
    const c = classifyIp(a);
    if (!c) return { error: `the origin host ${host} resolved to an address that is not valid` };
    if (RANK[c] > RANK[worst]) worst = c;
  }
  return worst;
}

/** `section.sub.name` split into its parts (the subsection may hold dots). */
function parts(key: string): { section: string; sub: string | null; name: string } {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  if (first < 0) return { section: key, sub: null, name: '' };
  if (first === last) return { section: key.slice(0, first), sub: null, name: key.slice(first + 1) };
  return { section: key.slice(0, first), sub: key.slice(first + 1, last), name: key.slice(last + 1) };
}

/** A key as it may be shown: the subsection of `url`, `credential`, `http` and `includeif` keys is dropped (it can hold a secret). */
export function safeKeyName(key: string): string {
  const p = parts(key.toLowerCase());
  if (p.sub !== null && ['url', 'credential', 'http', 'includeif'].includes(p.section))
    return `${p.section}.<…>.${p.name}`;
  return key.toLowerCase();
}

/** The credential helper the runner itself writes into a clone it made over https: the key and the values it may hold. */
export interface RunnerHelper {
  key: string;
  values: string[];
}

/** The runner's credential helper for an https origin, from the `-c credential.https://<host>.helper=...` pairs of its own git auth. */
export function runnerHelperOf(args: string[], host: string): RunnerHelper {
  const key = `credential.https://${host}.helper`.toLowerCase();
  const values: string[] = [];
  for (let i = 0; i + 1 < args.length; i++) {
    const kv = args[i + 1];
    if (args[i] !== '-c' || kv === undefined) continue;
    const eq = kv.indexOf('=');
    if (eq > 0 && kv.slice(0, eq).toLowerCase() === key) values.push(kv.slice(eq + 1));
  }
  return { key, values };
}

function programKey(
  key: string,
  value: string,
  runnerSsh: string | null,
  helper: RunnerHelper | null,
): boolean {
  const { section, name } = parts(key.toLowerCase());
  if (section === 'include' || section === 'includeif') return true;
  if (section === 'remote' && ['uploadpack', 'receivepack', 'vcs'].includes(name)) return true;
  if (section === 'core' && (name === 'gitproxy' || name === 'askpass')) return true;
  if (section === 'core' && name === 'sshcommand') return runnerSsh === null || value !== runnerSsh;
  if (section === 'credential') {
    if (helper && key.toLowerCase() === helper.key && (value === '' || helper.values.includes(value)))
      return false;
    return true;
  }
  if (section === 'gpg' && name === 'program') return true;
  return false;
}

/**
 * Tier 1, every brokered origin: the local keys that start a program on the workstation during a fetch or push. The
 * runner writes none of them except its own `core.sshCommand` (`runnerSsh`). Returns the refusal naming the key.
 */
export function tier1Refusal(
  cfg: Array<[string, string]>,
  runnerSsh: string | null,
  helper: RunnerHelper | null = null,
): string | null {
  for (const [k, v] of cfg)
    if (programKey(k, v, runnerSsh, helper))
      return `the clone's configuration sets ${safeKeyName(k)}, which can start a program: the runner does not run git there`;
  return null;
}

/** Tier 2, a loopback or private origin: tier 1 plus every key that redirects, rewrites, proxies or authenticates. */
export function tier2Refusal(
  cfg: Array<[string, string]>,
  runnerSsh: string | null,
  helper: RunnerHelper | null = null,
): string | null {
  const t1 = tier1Refusal(cfg, runnerSsh, helper);
  if (t1) return t1;
  for (const [k] of cfg) {
    const { section, name } = parts(k.toLowerCase());
    const bad =
      (section === 'url' && (name === 'insteadof' || name === 'pushinsteadof')) ||
      (section === 'remote' && (name === 'pushurl' || name === 'proxy')) ||
      section === 'http';
    if (bad)
      return `the clone's configuration sets ${safeKeyName(k)}, which can redirect a self-hosted git origin: the runner does not run git there`;
  }
  return null;
}

/**
 * A public origin keeps its owner's own `insteadOf` rewrites (https to ssh of the same host), but not one whose target is
 * this computer or the local network, a local path or a name that does not resolve: that would reach a self-hosted
 * server without the checks of tier 2.
 */
export async function rewriteTargetRefusal(
  cfg: Array<[string, string]>,
  allowLocal = false,
  classify: (host: string) => Promise<OriginClass | { error: string }> = (h) => classifyOriginHost(h),
): Promise<string | null> {
  for (const [k] of cfg) {
    const { section, sub, name } = parts(k);
    if (section.toLowerCase() !== 'url' || sub === null) continue;
    if (!['insteadof', 'pushinsteadof'].includes(name.toLowerCase())) continue;
    const target = parseOrigin(sub);
    let bad: boolean;
    if ('error' in target) bad = true;
    else if ('local' in target) bad = !allowLocal;
    else bad = (await classify(target.host)) !== 'public';
    if (bad)
      return `the clone's configuration sets ${safeKeyName(k)}, which rewrites an origin to a host the runner does not serve here: the runner does not run git there`;
  }
  return null;
}

export interface RegisteredRepo {
  repoId?: string;
  projectKey: string;
  name: string;
  remoteUrl: string;
  remoteUrlNormalized: string;
}

const hostKey = (h: string): string => {
  if (!h.includes(':')) return h;
  try {
    return new URL(`http://[${h}]/`).hostname;
  } catch {
    return h;
  }
};

/**
 * The registered repository an origin belongs to: same host, same kind of transport, same port (or the protocol default
 * on both sides), same path and, when the registered url names one, same ssh user. The reason names the host or the
 * repository, never a url.
 */
export function registeredMatch(
  o: ParsedOrigin,
  repos: readonly RegisteredRepo[],
): RegisteredRepo | { error: string } {
  const parsed = repos.flatMap((r) => {
    const p = parseOrigin(r.remoteUrl);
    return 'host' in p ? [{ r, p }] : [];
  });
  const sameHost = parsed.filter((x) => hostKey(x.p.host) === hostKey(o.host));
  if (sameHost.length === 0)
    return { error: `origin host ${o.host} is not a registered repository of a project on this workstation` };
  const sameScheme = sameHost.filter((x) => x.p.scheme === o.scheme);
  if (sameScheme.length === 0)
    return { error: `origin host ${o.host} is registered with another protocol than ${o.scheme}` };
  const samePort = sameScheme.filter((x) => x.p.port === o.port);
  if (samePort.length === 0)
    return {
      error: `origin port ${o.port} is not the registered port (${sameScheme[0]?.p.port}) of ${sameScheme[0]?.r.name}`,
    };
  const samePath = samePort.filter((x) => x.p.path === o.path);
  if (samePath.length === 0)
    return { error: `origin path differs from the registered repository ${samePort[0]?.r.name}` };
  const hit = samePath.find((x) => !x.p.user || x.p.user === o.user);
  if (!hit) return { error: `origin user differs from the registered repository ${samePath[0]?.r.name}` };
  return hit.r;
}

export const DEFAULT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=20';

/**
 * The environment and `-c` overrides of a brokered call to a loopback or private origin: no global or system git
 * configuration, only the origin's own protocol, the runner's ssh command, and the single-valued keys that start a
 * program pinned on the command line (they beat the file, so a change made after the check is harmless).
 */
export function hardenedBrokerEnv(
  o: ParsedOrigin,
  runnerSsh: string | null,
): { args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: o.scheme,
    GIT_TERMINAL_PROMPT: '0',
  };
  if (o.scheme === 'ssh') env.GIT_SSH_COMMAND = runnerSsh ?? DEFAULT_SSH_COMMAND;
  return {
    args: [
      '-c',
      'remote.origin.uploadpack=git-upload-pack',
      '-c',
      'remote.origin.receivepack=git-receive-pack',
      '-c',
      'push.gpgSign=false',
    ],
    env,
  };
}
