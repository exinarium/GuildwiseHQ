import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { type IpcRpcResponse, parseYamlDocumentsLimited, parseYamlLimited } from '@aom/shared';
import { underRoot } from '../box/folder-check.ts';
import { allowScriptsHint } from '../policy/installs.ts';
import { cliHint } from '../policy/local-command.ts';
import { maskedPaths, SERVICE_HOME, sandboxCommand } from '../runs/sandbox.ts';
import { HOST_LOCALE_CA_ENV } from '../runs/sandbox-env.ts';
import { startEgressProxy } from '../sandbox/egress-proxy.ts';
import { cacheEnv, ensureSharedCaches } from '../sandbox/sandbox.ts';
import { BREW_BIN_DIRS, type Executor, userBinDirs } from '../toolchain/exec.ts';
import { pnpmRefusal, pnpmVersionAt, pnpmVulnerable } from '../toolchain/pnpm.ts';
import { NO_PM_SWITCH } from './install-env.ts';

/**
 * A project package install for a card's worktree, run by the DevOps side of the runner (owner 2026-11-21: "Devops is
 * supposed to install dependencies"). With the credential scrub on, an agent's own Bash cannot write `package.json`, the
 * lockfiles or `node_modules/.bin` (Claude Code 2.1.330), so `aom devops install ...` asks for it: the runner, which is not
 * scrubbed, runs the package manager in that worktree under the local policy (R18-S): only the script-free modes, unless
 * the workstation owner allowed install scripts for the repository (`guildwise-runner repo allow-scripts <url>`).
 */

/** The IPC method of `aom devops install`. */
export const DEVOPS_INSTALL_RPC = 'devops.install';

export const DEPENDENCY_TOOLS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
export type DependencyTool = (typeof DEPENDENCY_TOOLS)[number];
export const DEPENDENCY_ACTIONS = ['install', 'add', 'remove'] as const;
export type DependencyAction = (typeof DEPENDENCY_ACTIONS)[number];

export interface DependencyChange {
  tool: DependencyTool;
  action: DependencyAction;
  packages: string[];
  dev?: boolean;
}

/** A registry package and an optional version range: no git, file, link or URL specs (they can bring code the plan cannot vet). */
const PACKAGE_SPEC = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[a-z0-9.^~<>=*|+ -]{1,60})?$/i;

/** What an agent's `aom devops install` sends; null and a reason when it is not one of the accepted forms. */
export function parseDependencyChange(
  p: Record<string, unknown>,
): { ok: true; change: DependencyChange } | { ok: false; reason: string } {
  const tool = p.tool;
  const action = p.action;
  if (typeof tool !== 'string' || !(DEPENDENCY_TOOLS as readonly string[]).includes(tool))
    return { ok: false, reason: `the package manager must be one of ${DEPENDENCY_TOOLS.join(', ')}` };
  if (typeof action !== 'string' || !(DEPENDENCY_ACTIONS as readonly string[]).includes(action))
    return { ok: false, reason: `the action must be one of ${DEPENDENCY_ACTIONS.join(', ')}` };
  const packages = Array.isArray(p.packages)
    ? p.packages.filter((x): x is string => typeof x === 'string')
    : [];
  if (action === 'install' && packages.length)
    return { ok: false, reason: '`install` takes no package names: use `add` to add a dependency' };
  if (action !== 'install' && !packages.length)
    return { ok: false, reason: `\`${action}\` needs package names` };
  if (packages.length > 20) return { ok: false, reason: 'at most 20 packages per request' };
  const bad = packages.find((x) => !PACKAGE_SPEC.test(x));
  if (bad)
    return {
      ok: false,
      reason: `"${bad.slice(0, 80)}" is not a registry package name (name or name@range); git, file and URL dependencies are not installed this way`,
    };
  return {
    ok: true,
    change: {
      tool: tool as DependencyTool,
      action: action as DependencyAction,
      packages,
      dev: p.dev === true,
    },
  };
}

/** The command for a change in `dir`: script-free flags forced on unless the repository may run install scripts. */
export function planDependencyChange(
  c: DependencyChange,
  dir: string,
  repo: string,
  scriptsAllowed: boolean,
): { ok: true; cmd: string; args: string[]; env: Record<string, string> } | { ok: false; reason: string } {
  const dev = c.dev === true;
  const verb: Record<DependencyTool, Record<DependencyAction, string[]>> = {
    npm: { install: ['install'], add: ['install', ...(dev ? ['--save-dev'] : [])], remove: ['uninstall'] },
    pnpm: { install: ['install'], add: ['add', ...(dev ? ['--save-dev'] : [])], remove: ['remove'] },
    yarn: { install: ['install'], add: ['add', ...(dev ? ['--dev'] : [])], remove: ['remove'] },
    bun: { install: ['install'], add: ['add', ...(dev ? ['--dev'] : [])], remove: ['remove'] },
  };
  const args = [...verb[c.tool][c.action], ...c.packages];
  if (scriptsAllowed) return { ok: true, cmd: c.tool, args, env: {} };
  const berry = c.tool === 'yarn' && existsSync(join(dir, '.yarnrc.yml'));
  if (berry) {
    let plugins = false;
    try {
      plugins = /^\s*plugins\s*:/m.test(readFileSync(join(dir, '.yarnrc.yml'), 'utf8'));
    } catch {}
    if (plugins)
      return {
        ok: false,
        reason: `.yarnrc.yml loads Yarn plugins (repository code): ${allowScriptsHint(repo)}`,
      };
  }
  const flags: Record<DependencyTool, string[]> = {
    // `--git=git`: a project `.npmrc` `git=<path>` would run that program even with --ignore-scripts
    npm: ['--ignore-scripts', '--git=git'],
    pnpm: ['--ignore-scripts', '--ignore-pnpmfile', '--config.manage-package-manager-versions=false'],
    yarn: berry ? ['--mode=skip-build'] : ['--ignore-scripts'],
    bun: ['--ignore-scripts'],
  };
  return {
    ok: true,
    cmd: c.tool,
    args: [...args, ...flags[c.tool]],
    env: { ...NO_PM_SWITCH, ...(c.tool === 'yarn' ? { YARN_IGNORE_PATH: '1' } : {}) },
  };
}

const tail = (s: string, n = 1500) => (s.length > n ? `...${s.slice(-n)}` : s);

// ---------------------------------------------------------------- what the workspace may install (registry only)

/** The registries an install may reach without a local allowance (policy.json `installRegistries` adds hosts). */
export const DEFAULT_REGISTRY_HOSTS = ['registry.npmjs.org', 'registry.yarnpkg.com'] as const;

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm-store', '.yarn']);

/** The files an install reads that decide what it fetches: copied to the stage, scanned there, installed from there. */
export const MANIFEST_FILES = new Set(['package.json', 'pnpm-workspace.yaml']);
export const LOCK_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
]);
export const CONFIG_FILES = new Set(['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml']);
const STAGED = new Set([...MANIFEST_FILES, ...LOCK_FILES, ...CONFIG_FILES, 'bun.lockb']);

/** A version a registry serves: a range or dist-tag, `npm:<name>@<range>`, or a workspace/catalog reference. */
export function isRegistrySpec(spec: string): boolean {
  const v = spec.trim();
  if (v === '' || v === '*' || v === 'latest') return true;
  if (/^(workspace|catalog):[\w.^~<>=*|+ -]*$/.test(v)) return true;
  if (v.startsWith('npm:')) return PACKAGE_SPEC.test(v.slice(4));
  return /^[\w.^~<>=*|+ -]{1,80}$/.test(v);
}

/** The relative paths of the staged files under `dir` (regular files only; symlinks and node_modules left out). */
export function stagedFiles(dir: string, max = 2000, maxDirs = 20000): string[] {
  const out: string[] = [];
  let dirs = 0;
  const walk = (rel: string, depth: number) => {
    if (out.length >= max || depth > 8 || ++dirs > maxDirs) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? join(rel, e.name) : e.name;
      if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(r, depth + 1);
      else if (e.isFile() && STAGED.has(e.name)) out.push(r);
    }
  };
  walk('', 0);
  return out;
}

/** All string values of a (nested) object. */
const leaves = (v: unknown): string[] =>
  typeof v === 'string'
    ? [v]
    : v && typeof v === 'object'
      ? Object.values(v as Record<string, unknown>).flatMap(leaves)
      : [];

/**
 * The text rule for the lockfiles that are not parsed (npm, yarn, bun). A scheme counts only when it does not continue a
 * name (`get-caller-file:`, `fast-json-patch:`, `'@actions/github':` are package names); `@` stays out of the look-behind
 * on purpose, so `x@file:../y` and `x@github:o/r` are still refused.
 */
const BAD_LOCK =
  /(git\+[a-z]+:|git:\/\/|(?<![\w.-])git@[a-z][\w-]*(\.[\w-]+)+:|(?<![\w./-])(github|gitlab|bitbucket):|(?<![\w./-])file:|(?<![\w./-])link:\/|(?<![\w./-])patch:|codeload\.github\.com)/i;

/** The rule a `BAD_LOCK` match broke. */
const lockRule = (m: string): SpecRule =>
  /^file:/i.test(m)
    ? 'file: spec'
    : /^patch:/i.test(m)
      ? 'patch: spec'
      : /^link:/i.test(m)
        ? 'absolute link'
        : 'git URL';

/** Every scheme-and-authority-looking token, backslashes and userinfo included, so `new URL` decides what its host is. */
const URL_TOKEN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>,{}()[\]]+/gi;

/**
 * Whether a URL found in a lockfile or registry setting goes to an allowed registry, parsed exactly as Node does (WHATWG
 * `new URL`): https only, no userinfo, no backslash, the hostname in the allowed set. `https://evil.com\@registry.npmjs.org`
 * is evil.com to Node, so it is refused.
 */
export function registryUrlProblem(raw: string, hosts: ReadonlySet<string>): string | null {
  if (raw.includes('\\')) return 'a URL has a backslash';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'a URL does not parse';
  }
  if (u.protocol !== 'https:') return 'a URL is not https';
  if (u.username || u.password) return 'a URL carries a user or password';
  if (!hosts.has(u.hostname.toLowerCase())) return 'a URL goes to a host that is not an allowed registry';
  return null;
}

/** Proxy and TLS keys of the package managers' config files: they redirect or weaken the install's network. */
const NPMRC_NET =
  /^\s*(proxy|https-proxy|http-proxy|noproxy|no-proxy|strict-ssl|ca|cafile|cert|key|certfile|keyfile|local-address|maxsockets)\s*=/im;
const YARN1_NET = /^\s*"?(proxy|https-proxy|http-proxy|strict-ssl|ca|cafile)"?\s/im;
const YARNRC_YML_NET =
  /^\s*(httpProxy|httpsProxy|enableStrictSsl|caFilePath|httpsCaFilePath|httpsCertFilePath|httpsKeyFilePath|unsafeHttpWhitelist)\s*:/m;
const BUNFIG_NET = /^\s*(ca|cafile|proxy|https_proxy|http_proxy)\s*=/im;

/** The proxy and TLS keys a config file sets (names only, never values). */
export function networkConfigKeys(name: string, text: string): string[] {
  const re =
    name === '.npmrc'
      ? NPMRC_NET
      : name === '.yarnrc'
        ? YARN1_NET
        : name === '.yarnrc.yml'
          ? YARNRC_YML_NET
          : BUNFIG_NET;
  const g = new RegExp(re.source, `${re.flags.replace('g', '')}g`);
  return [...new Set([...text.matchAll(g)].map((m) => (m[1] as string).toLowerCase()))];
}

export type SpecRule =
  | 'link escapes the worktree'
  | 'absolute link'
  | 'file: spec'
  | 'patch: spec'
  | 'git URL'
  | 'non-registry URL'
  | 'not a registry package';

/** A registry version, a relative link to check, or the rule the spec breaks (never the spec itself). */
export function classifySpec(
  spec: string,
): { kind: 'registry' } | { kind: 'link'; path: string } | { kind: 'refused'; rule: SpecRule } {
  const v = spec.trim();
  if (isRegistrySpec(v)) return { kind: 'registry' };
  if (/^link:/i.test(v)) {
    const p = v.slice(5);
    if (p === '' || /^([/~]|[A-Za-z]:)/.test(p) || /[\\\0\r\n]/.test(p))
      return { kind: 'refused', rule: 'absolute link' };
    return { kind: 'link', path: p };
  }
  if (/^file:/i.test(v)) return { kind: 'refused', rule: 'file: spec' };
  if (/^patch:/i.test(v)) return { kind: 'refused', rule: 'patch: spec' };
  if (
    /^(git\+[a-z]+:|git:\/\/|git@|(github|gitlab|bitbucket|gist):)/i.test(v) ||
    /^[\w.-]+\/[\w.-]+(#.*)?$/.test(v)
  )
    return { kind: 'refused', rule: 'git URL' };
  if (v.includes('://')) return { kind: 'refused', rule: 'non-registry URL' };
  return { kind: 'refused', rule: 'not a registry package' };
}

/** The root-relative POSIX path a relative link names from `baseDir`, or null when it leaves the root. */
export function linkTarget(baseDir: string, linkPath: string): string | null {
  const t = posix.normalize(posix.join(baseDir || '.', linkPath));
  return t === '..' || t.startsWith('../') || posix.isAbsolute(t) ? null : t === '.' ? '' : t;
}

/** A relative link that passed the lexical check and still has to be judged with symlinks followed. */
export interface LinkRef {
  /** The un-normalized root-relative path (the box resolves it physically). */
  raw: string;
  /** The refusal message for the rule it breaks. */
  msg: (rule: string) => string;
}

const npmName = (n: string): string | null =>
  n.length <= 100 && /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(n) ? n : null;

/** A lockfile `version:` value: a version, a peer-suffixed version or an alias target; else judged as a spec. */
const lockVersion = (v: string): ReturnType<typeof classifySpec> => {
  const bare = v.split('(')[0] as string; // peer suffixes nest: 7.2.0(a@1(b@2))
  if (/^[\w.+-]+$/.test(bare) || /^(@[\w.-]+\/)?[\w.-]+@[\w.+-]+$/.test(bare)) return { kind: 'registry' };
  return classifySpec(v);
};

const posixRel = (p: string) => p.split(sep).join('/');

/**
 * Refuses an install over a workspace that names anything but registry packages: every package.json (dependencies,
 * overrides, resolutions, packageExtensions, pnpm.overrides, pnpm.packageExtensions, pnpm.patchedDependencies), every
 * pnpm-workspace.yaml (overrides, catalog, catalogs, packageExtensions, patchedDependencies), .yarnrc.yml packageExtensions,
 * the lockfiles (git, file, patch, absolute link entries, any URL not to an allowed registry) and the registry settings
 * (.npmrc, .yarnrc, .yarnrc.yml, bunfig.toml, pnpm-workspace.yaml). Bun's binary `bun.lockb` is refused (it cannot be read
 * reliably). Returns the reasons, empty when fine. `dir` is the stage the install runs from.
 */
export function scanWorkspace(
  dir: string,
  allowedHosts: readonly string[] = [],
  allowNetworkConfig = false,
): string[] {
  return scanWorkspaceDetailed(dir, allowedHosts, allowNetworkConfig).problems;
}

/** `scanWorkspace`, plus the relative links that passed and still need the symlink check. */
export function scanWorkspaceDetailed(
  dir: string,
  allowedHosts: readonly string[] = [],
  allowNetworkConfig = false,
): { problems: string[]; links: LinkRef[] } {
  const links: LinkRef[] = [];
  const hosts = new Set([...DEFAULT_REGISTRY_HOSTS, ...allowedHosts].map((h) => h.toLowerCase()));
  const problems: string[] = [];
  const specs = (where: string, v: unknown) => {
    for (const spec of leaves(v))
      if (!isRegistrySpec(spec) && !spec.startsWith('$'))
        problems.push(`${where} names something that is not a registry package`);
  };
  const urls = (where: string, text: string) => {
    for (const m of text.matchAll(URL_TOKEN)) {
      const p = registryUrlProblem(m[0], hosts);
      if (p) problems.push(`${where}: ${p}`);
    }
  };
  const addLink = (baseDir: string, path: string, msg: (rule: string) => string) => {
    const base = baseDir === '.' ? '' : baseDir;
    if (linkTarget(base, path) === null) problems.push(msg('link escapes the worktree'));
    else links.push({ raw: base ? `${base}/${path}` : path, msg });
  };
  /** One spec of a pnpm lockfile (`isVersion`: a resolved `version:`, else a specifier). */
  const lockSpec = (value: unknown, isVersion: boolean, baseDir: string, msg: (rule: string) => string) => {
    if (typeof value !== 'string') return;
    const c = isVersion ? lockVersion(value) : classifySpec(value);
    if (c.kind === 'link') addLink(baseDir, c.path, msg);
    else if (c.kind === 'refused') problems.push(msg(c.rule));
  };
  const checkPnpmLock = (rel: string, text: string) => {
    let docs: unknown[];
    try {
      docs = parseYamlDocumentsLimited(text, 20);
    } catch {
      problems.push(`${rel} is not valid YAML`);
      return;
    }
    const lockDir = dirname(posixRel(rel));
    const obj = (v: unknown): Record<string, unknown> =>
      v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    for (const raw of docs) {
      const doc = obj(raw);
      for (const [key, imp] of Object.entries(obj(doc.importers))) {
        const where = /^[\w@./+-]{1,200}$/.test(key) ? `importer ${key}` : 'an importer';
        const importerDir = posix.join(lockDir === '.' ? '' : lockDir, key);
        for (const [field, deps] of Object.entries(obj(imp))) {
          for (const [n, entry] of Object.entries(obj(deps))) {
            const nm = npmName(n);
            const msg = (rule: string) => `${rel} ${where} ${field} ${nm ? `"${nm}"` : 'an entry'}: ${rule}`;
            if (typeof entry === 'string') lockSpec(entry, true, importerDir, msg);
            else {
              lockSpec(obj(entry).specifier, false, importerDir, msg);
              lockSpec(obj(entry).version, true, importerDir, msg);
            }
          }
        }
      }
      const base = lockDir === '.' ? '' : lockDir;
      for (const [key, pk] of Object.entries(obj(doc.packages))) {
        const at = key.lastIndexOf('@');
        const nm = npmName((at > 0 ? key.slice(0, at) : key).replace(/^\//, ''));
        const msg = (rule: string) => `${rel} packages ${nm ? `"${nm}"` : 'an entry'}: ${rule}`;
        const res = obj(obj(pk).resolution);
        const keys = Object.keys(res).sort().join(',');
        if (res.type === 'directory' || 'directory' in res) problems.push(msg('file: spec'));
        else if (res.type === 'git' || 'repo' in res || 'commit' in res) problems.push(msg('git URL'));
        else if (typeof res.tarball === 'string' && /^file:/i.test(res.tarball))
          problems.push(msg('file: spec'));
        else if (keys === 'integrity') continue;
        else if (keys === 'integrity,tarball' && typeof res.tarball === 'string') {
          const p = registryUrlProblem(res.tarball, hosts);
          if (p) problems.push(`${rel} packages ${nm ? `"${nm}"` : 'an entry'}: ${p}`);
        } else problems.push(msg('not a registry package'));
      }
      for (const [key, sn] of Object.entries(obj(doc.snapshots))) {
        const at = key.lastIndexOf('@');
        const where = npmName((at > 0 ? key.slice(0, at) : key).replace(/^\//, ''));
        for (const field of ['dependencies', 'optionalDependencies'])
          for (const [n, v] of Object.entries(obj(obj(sn)[field]))) {
            const nm = npmName(n);
            lockSpec(
              v,
              true,
              base,
              (rule) =>
                `${rel} snapshots ${where ? `"${where}" ` : ''}${field} ${nm ? `"${nm}"` : 'an entry'}: ${rule}`,
            );
          }
      }
      if (doc.patchedDependencies && Object.keys(obj(doc.patchedDependencies)).length)
        problems.push(`${rel} patchedDependencies: patch: spec`);
      for (const [cat, entries] of Object.entries(obj(doc.catalogs)))
        for (const [n, entry] of Object.entries(obj(entries))) {
          const nm = npmName(n);
          lockSpec(
            obj(entry).specifier,
            false,
            base,
            (rule) => `${rel} catalogs ${npmName(cat) ?? 'an entry'} ${nm ? `"${nm}"` : 'an entry'}: ${rule}`,
          );
        }
    }
  };
  for (const rel of stagedFiles(dir)) {
    const name = basename(rel);
    let text: string;
    try {
      text = readFileSync(join(dir, rel), name === 'bun.lockb' ? 'latin1' : 'utf8');
    } catch {
      problems.push(`${rel} cannot be read`);
      continue;
    }
    if (name === 'bun.lockb') {
      problems.push(
        `${rel} is a binary Bun lockfile, which is not checked: switch to the text lockfile (bun install --save-text-lockfile, then remove bun.lockb)`,
      );
      continue;
    }
    if (name === 'package.json') {
      let pkg: Record<string, unknown>;
      try {
        pkg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        problems.push(`${rel} is not valid JSON`);
        continue;
      }
      for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (!deps || typeof deps !== 'object') continue;
        for (const [n, spec] of Object.entries(deps as Record<string, unknown>)) {
          const c = typeof spec === 'string' ? classifySpec(spec) : null;
          if (c?.kind === 'registry') continue;
          const nm = npmName(n);
          const msg = (rule: string) =>
            `${rel} ${field}: an entry is not a registry package (${nm ? `"${nm}": ` : ''}${rule})`;
          if (c?.kind === 'link') addLink(dirname(posixRel(rel)), c.path, msg);
          else problems.push(msg(c?.kind === 'refused' ? c.rule : 'not a registry package'));
        }
      }
      const pnpm = (pkg.pnpm ?? {}) as Record<string, unknown>;
      specs(`${rel} overrides`, pkg.overrides);
      specs(`${rel} resolutions`, pkg.resolutions);
      specs(`${rel} packageExtensions`, pkg.packageExtensions);
      specs(`${rel} pnpm.overrides`, pnpm.overrides);
      specs(`${rel} pnpm.packageExtensions`, pnpm.packageExtensions);
      if (pnpm.patchedDependencies && Object.keys(pnpm.patchedDependencies as object).length)
        problems.push(`${rel} pnpm.patchedDependencies: patched dependencies are not installed this way`);
      continue;
    }
    if (name === 'pnpm-workspace.yaml' || name === '.yarnrc.yml') {
      let doc: Record<string, unknown> = {};
      try {
        doc = (parseYamlLimited(text, 20) ?? {}) as Record<string, unknown>;
      } catch {
        problems.push(`${rel} is not valid YAML`);
        continue;
      }
      if (name === 'pnpm-workspace.yaml') {
        specs(`${rel} overrides`, doc.overrides);
        specs(`${rel} catalog`, doc.catalog);
        specs(`${rel} catalogs`, doc.catalogs);
        if (doc.patchedDependencies && Object.keys(doc.patchedDependencies as object).length)
          problems.push(`${rel} patchedDependencies: patched dependencies are not installed this way`);
      }
      specs(`${rel} packageExtensions`, doc.packageExtensions);
      if (name === '.yarnrc.yml') {
        const keys = networkConfigKeys(name, text);
        if (keys.length && !allowNetworkConfig)
          problems.push(
            `${rel} sets ${keys.join(', ')} (proxy or TLS): not allowed unless policy.json installNetworkConfig is on`,
          );
      }
      urls(rel, text);
      continue;
    }
    if (CONFIG_FILES.has(name) || name === '.yarnrc.yml') {
      const keys = networkConfigKeys(name, text);
      if (keys.length && !allowNetworkConfig)
        problems.push(
          `${rel} sets ${keys.join(', ')} (proxy or TLS): not allowed unless policy.json installNetworkConfig is on`,
        );
    }
    if (name === 'pnpm-lock.yaml') checkPnpmLock(rel, text);
    else if (LOCK_FILES.has(name)) {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const bad = BAD_LOCK.exec(lines[i] as string);
        if (bad) {
          problems.push(
            `${rel} has a non-registry dependency (git, file, link or patch): line ${i + 1}, ${lockRule(bad[0])}`,
          );
          break;
        }
      }
    }
    urls(rel, text);
  }
  return { problems: [...new Set(problems)], links };
}

// ---------------------------------------------------------------- where and with what it runs

const PASS = HOST_LOCALE_CA_ENV;

/**
 * The whole environment of the install (nothing else is inherited): PATH, the sandbox HOME, temp, this worktree's own
 * package caches, locale and CA settings, the egress proxy (the only way out of the box), git without system or global
 * config, and the plan's package-manager switches. No token, no SSH agent, no git credential helper, no AOM_ or cloud
 * variable, no proxy of the runner's own.
 */
export function installEnv(o: {
  path: string;
  cacheRoot: string;
  parent: NodeJS.ProcessEnv;
  extra: Record<string, string>;
  proxyPort?: number;
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PASS) {
    const v = o.parent[k];
    if (v) out[k] = v;
  }
  const cache = cacheEnv(o.cacheRoot);
  const proxy = o.proxyPort ? `http://127.0.0.1:${o.proxyPort}` : undefined;
  Object.assign(out, {
    PATH: o.path,
    HOME: SERVICE_HOME,
    TMPDIR: '/tmp',
    XDG_CACHE_HOME: `${SERVICE_HOME}/.cache`,
    XDG_CONFIG_HOME: `${SERVICE_HOME}/.config`,
    npm_config_cache: cache.npm_config_cache,
    npm_config_store_dir: cache.npm_config_store_dir,
    pnpm_config_store_dir: cache.pnpm_config_store_dir,
    YARN_CACHE_FOLDER: cache.YARN_CACHE_FOLDER,
    BUN_INSTALL_CACHE_DIR: join(o.cacheRoot, 'bun'),
    COREPACK_HOME: join(o.cacheRoot, 'corepack'),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    npm_config_update_notifier: 'false',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(proxy
      ? {
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          http_proxy: proxy,
          https_proxy: proxy,
          NO_PROXY: '',
          no_proxy: '',
          npm_config_proxy: proxy,
          npm_config_https_proxy: proxy,
          YARN_HTTP_PROXY: proxy,
          YARN_HTTPS_PROXY: proxy,
          NODE_USE_ENV_PROXY: '1',
        }
      : {}),
    ...o.extra,
  });
  return out;
}

/** `<data dir>/install-cache`: the install caches, inside the runner's data dir, which every agent sandbox hides. */
export const installCacheRoot = (paths: { root: string }): string => join(paths.root, 'install-cache');

/** The file in each install cache naming the worktree it belongs to (for the sweep). */
export const CACHE_OWNER_FILE = 'worktree';

/** `<root>/<sha256(worktree)[:16]>`: the install cache of one worktree. */
export const installCacheDir = (root: string, worktree: string): string =>
  join(root, createHash('sha256').update(resolve(worktree)).digest('hex').slice(0, 16));

/** A cache younger than this is never swept for a missing owner file: another install may be creating it right now. */
export const CACHE_SWEEP_GRACE_MS = 10 * 60_000;

/**
 * Removes the install caches whose worktree is gone, and old caches that name none. A cache without an owner file that is
 * younger than `CACHE_SWEEP_GRACE_MS` is left alone (its install may not have written the file yet). Returns how many.
 */
export async function sweepInstallCaches(
  root: string,
  exists: (p: string) => boolean = existsSync,
  now: number = Date.now(),
): Promise<number> {
  let n = 0;
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{16}$/.test(name)) continue;
    const dir = join(root, name);
    let owner = '';
    try {
      owner = readFileSync(join(dir, CACHE_OWNER_FILE), 'utf8').trim();
    } catch {}
    if (owner && installCacheDir(root, owner) === dir && exists(owner)) continue;
    if (!owner) {
      try {
        if (now - statSync(dir).mtimeMs < CACHE_SWEEP_GRACE_MS) continue;
      } catch {
        continue;
      }
    }
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    n++;
  }
  return n;
}

/** One install per worktree at a time. */
const running = new Set<string>();

/** Does an `aom devops install` run in `dir` (or a folder inside it) right now? */
export function installRunning(dir: string): boolean {
  const key = resolve(dir);
  return [...running].some((r) => r === key || r.startsWith(`${key}${sep}`));
}

/** What an install may leave behind besides the staged files: Yarn PnP state (node_modules go back per package folder). */
const PNP_OUTPUTS = ['.pnp.cjs', '.pnp.loader.mjs', join('.yarn', 'install-state.gz')];

/** Folders never re-opened read-only in the install box, however a tool is installed: too broad. */
const BROAD = [
  '',
  '.local',
  join('.local', 'share'),
  join('.local', 'state'),
  '.config',
  '.cache',
  '.npm',
  '.yarn',
];

/**
 * The paths re-opened read-only inside the box (the real home is hidden): exactly the package manager (its single file,
 * or for a JavaScript one its package folder) and the Node install it needs. Never the home, a broad folder, or an
 * ancestor of a path that stays masked.
 */
export function exactReopens(o: {
  toolPath: string | null;
  nodeExec: string;
  realHome: string;
  masked: string[];
}): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    if (BROAD.some((b) => resolve(o.realHome, b) === p)) return;
    if (o.masked.some((m) => m === p || m.startsWith(`${p}${sep}`))) return;
    if (!out.includes(p)) out.push(p);
  };
  // the Node install: <root>/bin/node
  try {
    add(dirname(dirname(realpathSync(o.nodeExec))));
  } catch {}
  if (o.toolPath) {
    try {
      const real = realpathSync(o.toolPath);
      if (/\.(c|m)?js$/.test(real)) {
        // a JavaScript package manager: its package folder (the nearest one with a package.json)
        let d = dirname(real);
        while (d !== dirname(d) && !existsSync(join(d, 'package.json'))) d = dirname(d);
        if (d !== dirname(d)) add(d);
      } else add(real); // a native binary or script: the file alone
    } catch {}
  }
  return out;
}

/**
 * e2e-found-fixes B2: the agents' PATH pin check, both halves, as `aom devops install` needs it when it looks a tool up
 * (S1: a getter, read at lookup time). `waiting`: DevOps-registered toolchains not approved on this computer yet (their
 * bin and read folders); `treeOk`: the tree pin of the box-writable tool folders (`ToolchainRegistry.treeOk`);
 * `guardedRootOf`: the box-writable root a path lies under (real paths), or null.
 */
export interface ToolGate {
  waiting: ReadonlyArray<{ name: string; hash: string; dirs: readonly string[] }>;
  treeOk(dir: string): boolean;
  guardedRootOf(path: string): string | null;
}

export type FoundPackageManager =
  /** `real`: the checked real path of the tool, which is what runs. */
  | { toolPath: string; real: string; nodeExec?: string }
  /** Nothing allowed was found, but a tool that waits for the owner (or changed) was: the plain reason. */
  | { refusal: string };

const realOf = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

type Skip = { kind: 'waiting'; name: string; hash: string } | { kind: 'changed'; dir: string };

/**
 * B2: may the tool `file` found in `candDir` run? (1) neither the folder, the tool's real path nor its folder lies under a
 * toolchain that waits for the owner; (2) the folder passes the tree pin; (3) the real path's folder passes it too, or
 * the real path lies under the SAME guarded root as the pinned folder (a pinned `bin/npm -> ../lib/...` link fixes its
 * target; both roots must be known, never two nulls).
 */
function toolDirAllowed(candDir: string, real: string, gate: ToolGate): Skip | null {
  const cand = realOf(candDir) ?? resolve(candDir);
  for (const w of gate.waiting)
    for (const d of w.dirs) {
      const root = realOf(d) ?? resolve(d);
      if ([candDir, cand, real, dirname(real)].some((p) => underRoot(p, root)))
        return { kind: 'waiting', name: w.name, hash: w.hash };
    }
  if (!gate.treeOk(candDir)) return { kind: 'changed', dir: candDir };
  if (gate.treeOk(dirname(real))) return null;
  const a = gate.guardedRootOf(cand);
  const b = gate.guardedRootOf(real);
  return a !== null && b !== null && a === b ? null : { kind: 'changed', dir: dirname(real) };
}

const OPEN_GATE: ToolGate = { waiting: [], treeOk: () => true, guardedRootOf: () => null };

/**
 * GHSA-jg5c-8mvg-5wph: why the package manager found at `real` must not run (a vulnerable pnpm), else null. An unknown
 * version is not refused.
 */
export function vulnerablePackageManager(cmd: string, real: string): string | null {
  const v = cmd === 'pnpm' ? pnpmVersionAt(real) : null;
  if (!v || !pnpmVulnerable(v)) return null;
  return `${pnpmRefusal(v)} (${real}): run aom toolchain ensure pnpm, or check the environment again on the Desk`;
}

/**
 * Where the package manager is, and which Node runs it: the registered agent toolchains first (a tool DevOps installed
 * at user level and registered with `aom toolchain add`; its own Node, from the same bin folder or another toolchain bin
 * folder, then runs it), else the user bin folders, the runner's PATH and Homebrew with the runner's own Node.
 * e2e-found-fixes B2: every candidate passes `toolDirAllowed` (`gate` is read now, at lookup time); a tool only a waiting
 * toolchain (or a changed folder) has is refused with the step that fixes it.
 */
export function findPackageManager(
  cmd: string,
  o: {
    toolchainDirs: readonly string[];
    realHome: string;
    path: string;
    gate?: () => ToolGate;
    /** The Homebrew bin folders searched last (default `BREW_BIN_DIRS`); tests pass their own. */
    brewDirs?: readonly string[];
  },
): FoundPackageManager | null {
  const gate = o.gate ? o.gate() : OPEN_GATE;
  const skipped: Skip[] = [];
  const pick = (name: string, path: string): { file: string; real: string } | null => {
    for (const d of path.split(delimiter)) {
      const f = whichIn(name, d);
      if (!f) continue;
      const real = realOf(f);
      if (!real) continue;
      const skip = toolDirAllowed(d, real, gate);
      if (!skip) return { file: f, real };
      skipped.push(skip);
    }
    return null;
  };
  const toolchains = o.toolchainDirs.filter((x, i, a) => x && a.indexOf(x) === i).join(delimiter);
  const fromToolchain = toolchains ? pick(cmd, toolchains) : null;
  if (fromToolchain) {
    const node = pick('node', [dirname(fromToolchain.file), toolchains].join(delimiter));
    return {
      toolPath: fromToolchain.file,
      real: fromToolchain.real,
      // the checked real path of the toolchain Node is what runs (PREREVIEW 1)
      ...(node ? { nodeExec: node.real } : {}),
    };
  }
  const searchPath = [
    ...userBinDirs(o.realHome),
    ...o.path.split(delimiter),
    ...(o.brewDirs ?? BREW_BIN_DIRS),
  ]
    .filter((x, i, a) => x && a.indexOf(x) === i)
    .join(delimiter);
  const found = pick(cmd, searchPath);
  if (found) return { toolPath: found.file, real: found.real };
  // nothing allowed: say why, when a waiting toolchain or a changed folder has the tool
  const waiting =
    skipped.find((x) => x.kind === 'waiting') ??
    gate.waiting
      .filter((w) => w.dirs.some((d) => whichIn(cmd, d)))
      .map((w): Skip => ({ kind: 'waiting', name: w.name, hash: w.hash }))[0];
  if (waiting?.kind === 'waiting')
    return {
      refusal: `\`${cmd}\` is in the tool "${waiting.name}" DevOps registered, which waits for your yes on this computer: run \`${cliHint(`toolchain approve ${waiting.hash}`)}\` (it is on the Desk), then ask again`,
    };
  const changed = skipped.find((x) => x.kind === 'changed');
  if (changed?.kind === 'changed')
    return {
      refusal: `\`${cmd}\` in ${changed.dir} changed since it was installed; approve it on this computer (\`${cliHint('pending')}\`) or ask DevOps to reinstall it`,
    };
  return null;
}

/**
 * `cmd` in folder `d` when it is an executable file there, else null. runner-bare-bin: a relative or empty PATH entry is
 * skipped (it would resolve against whatever the cwd is), and a file without execute permission is not a match.
 */
export function whichIn(cmd: string, d: string): string | null {
  if (!d || !isAbsolute(d)) return null;
  const f = join(d, cmd);
  try {
    if (!statSync(f).isFile()) return null;
    accessSync(f, constants.X_OK);
    return f;
  } catch {
    return null;
  }
}

/**
 * A box with nothing but the system binaries and the given folders: the staging copies run here, so a symlink the shift
 * plants resolves inside this view (the worktree, the stage, /usr) and never reaches a secret. No network, no /proc.
 */
export function stagingBoxArgs(binds: Array<{ host: string; at: string; write: boolean }>): string[] {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--tmpfs',
    '/tmp',
  ];
  for (const d of ['/bin', '/sbin', '/lib', '/lib64', '/lib32']) {
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink()) args.push('--symlink', readlinkSync(d), d);
      else if (st.isDirectory()) args.push('--ro-bind', d, d);
    } catch {}
  }
  for (const b of binds) args.push(b.write ? '--bind' : '--ro-bind', b.host, b.at);
  return args;
}

/** The names find(1) looks for (the STAGED set). */
const FIND_NAMES = [...STAGED].map((n) => `-name '${n}'`).join(' -o ');

/**
 * Inside the staging box: list the staged files of the worktree (/w) with find (no symlink is followed, one file system,
 * depth and count bounded), then copy each into the stage (/s) and the pristine copy (/o). A path whose real path leaves
 * /w, or that is not a regular file when it is copied, ends the box with exit 3.
 */
// submodule folders are staged like any other folder: their manifests and lockfiles are copied the same way
const COPY_IN = `set -e
cd /w
find . -maxdepth 9 -xdev \\( -name node_modules -o -name .git -o -name .pnpm-store -o -name .yarn \\) -prune -o -type f \\( ${FIND_NAMES} \\) -print0 | head -z -n 2000 > /tmp/list
while IFS= read -r -d '' rel; do
  rel=\${rel#./}
  r=$(realpath -e -- "/w/$rel") || exit 3
  case "$r" in /w/*) ;; *) exit 3 ;; esac
  [ -f "$r" ] || exit 3
  mkdir -p -- "$(dirname -- "/s/$rel")" "$(dirname -- "/o/$rel")"
  cat -- "$r" > "/s/$rel"
  cat -- "/s/$rel" > "/o/$rel"
done < /tmp/list`;

/** Prints, NUL-separated, every argument whose physical real path (symlinks followed, target may be missing) is not under /w. */
const LINK_CHECK = `for t in "$@"; do
  r=$(realpath -m -- "/w/$t") || { printf '%s\\0' "$t"; continue; }
  case "$r/" in /w/*) ;; *) printf '%s\\0' "$t" ;; esac
done`;

/**
 * Inside the copy-back box, in two passes: first every target is checked (a folder whose real path leaves /w ends the box
 * before anything is written), then the files the install changed (stage /s against the pristine /o) are written through a
 * temp file and a rename, and each package folder's node_modules is built beside the old one and swapped in with renames
 * (the old one is restored if the swap fails). Arguments: `f <rel>` for a file, `m <dir>` for a node_modules folder.
 */
const COPY_BACK = `set -e
inside() { case "$1/" in /w/*) return 0 ;; *) return 1 ;; esac; }
changed() { [ -f "/s/$1" ] && [ ! -L "/s/$1" ] && ! { [ -f "/o/$1" ] && cmp -s -- "/s/$1" "/o/$1"; }; }
check() {
  while [ "$#" -gt 1 ]; do
    kind=$1; rel=$2; shift 2
    if [ "$kind" = f ]; then
      changed "$rel" || continue
      d=$(dirname -- "/w/$rel")
      while [ ! -e "$d" ] && [ ! -L "$d" ]; do d=$(dirname -- "$d"); done
      rd=$(realpath -e -- "$d") || exit 3
      inside "$rd" || exit 3
    else
      [ -d "/s/$rel/node_modules" ] && [ ! -L "/s/$rel/node_modules" ] || continue
      rd=$(realpath -e -- "/w/$rel") || exit 3
      inside "$rd" || exit 3
    fi
  done
}
write() {
  while [ "$#" -gt 1 ]; do
    kind=$1; rel=$2; shift 2
    if [ "$kind" = f ]; then
      changed "$rel" || continue
      d=$(dirname -- "/w/$rel")
      mkdir -p -- "$d"
      rd=$(realpath -e -- "$d") || exit 3
      inside "$rd" || exit 3
      t="$rd/.aom-install-$$"
      cat -- "/s/$rel" > "$t"
      mv -f -- "$t" "$rd/$(basename -- "$rel")"
    else
      s="/s/$rel/node_modules"
      [ -d "$s" ] && [ ! -L "$s" ] || continue
      rd=$(realpath -e -- "/w/$rel") || exit 3
      inside "$rd" || exit 3
      new="$rd/node_modules.aom-new-$$"; old="$rd/node_modules.aom-old-$$"
      rm -rf -- "$new"
      cp -a -- "$s" "$new"
      if [ -e "$rd/node_modules" ] || [ -L "$rd/node_modules" ]; then mv -- "$rd/node_modules" "$old"; fi
      if mv -- "$new" "$rd/node_modules"; then rm -rf -- "$old"; else
        if [ -e "$old" ]; then mv -- "$old" "$rd/node_modules"; fi
        exit 3
      fi
    fi
  done
}
check "$@"
write "$@"`;

/**
 * Runs the change for the worktree and answers the agent's request:
 * 1. staging, in a box that sees only the worktree (read-only) and the stage: the files that decide what is fetched are
 *    copied there (symlinks resolve inside that view only; a path that leaves the worktree refuses the install);
 * 2. the scan, on the stage (out of every agent's reach);
 * 3. the package manager, in the stage, in the runner's bubblewrap profile with its own network namespace: the only way out
 *    is the runner's egress proxy, which lets a CONNECT through to the allowed registry hosts on 443 and nothing else; the
 *    real home and the runner's data dir hidden (only the package manager and the Node install re-opened, exactly); this
 *    worktree's own package caches; `installEnv` as the whole environment;
 * 4. copy-back, in a box that sees only the worktree, the stage and the pristine copy.
 */
export async function runDependencyChange(o: {
  dir: string;
  repo: string;
  change: DependencyChange;
  exec: Executor;
  scriptsAllowed: boolean;
  allowedRegistries?: readonly string[];
  allowNetworkConfig?: boolean;
  runnerRoot: string;
  realHome: string;
  /**
   * Root of the install caches, under the runner's data dir and outside every agent sandbox (`<data dir>/install-cache`):
   * each worktree gets `<cacheRoot>/<hash>` (no cache shared across worktrees, none an agent can write).
   */
  cacheRoot: string;
  /** Under the runner's data dir (out of every agent's reach): the stage and the private /tmp live here. */
  tmpRoot: string;
  parentEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Test hook: start the egress proxy (default `startEgressProxy`). */
  startProxy?: typeof startEgressProxy;
  /**
   * The bin folders of the agent toolchains (`ToolchainRegistry.resolve().pathDirs`): a package manager that DevOps
   * installed and registered (`aom toolchain add`) is looked for there first, and then runs with that toolchain's Node.
   */
  toolchainDirs?: readonly string[];
  /**
   * e2e-found-fixes B2: the agents' PATH pin check (waiting toolchains, tree pins), read when the tool is looked up.
   * Absent: no check (tests of the install mechanics only; the runner always passes it).
   */
  toolGate?: () => ToolGate;
  /** Test hook: the Homebrew bin folders the package manager is looked for in last (default `BREW_BIN_DIRS`). */
  brewDirs?: readonly string[];
  /**
   * The symlink check of relative links: given the worktree and the un-normalized root-relative targets, the ones whose
   * real path leaves the worktree (null: the check could not run). Default: a staging box (`LINK_CHECK`).
   */
  checkLinks?: (dir: string, raws: string[]) => Promise<Set<string> | null>;
}): Promise<IpcRpcResponse> {
  const plan = planDependencyChange(o.change, o.dir, o.repo, o.scriptsAllowed);
  if (!plan.ok) return { ok: false, error: `DevOps did not run it: ${plan.reason}` };
  const key = resolve(o.dir);
  if (running.has(key))
    return {
      ok: false,
      error: 'DevOps did not run it: another install is running in this worktree; ask again when it ends',
    };
  running.add(key);
  // caches of worktrees that are gone go first (cheap: one listing of the cache root)
  await sweepInstallCaches(o.cacheRoot).catch(() => 0);
  const line = `${plan.cmd} ${plan.args.join(' ')}`;
  const refuse = (why: string): IpcRpcResponse => ({ ok: false, error: `DevOps did not run it: ${why}` });
  let work: string | undefined;
  let proxy: { close(): Promise<void> } | undefined;
  try {
    await mkdir(o.tmpRoot, { recursive: true, mode: 0o700 });
    work = await mkdtemp(join(o.tmpRoot, 'aom-install-'));
    const stage = join(work, 'stage');
    const orig = join(work, 'orig');
    const runTmp = join(work, 'tmp');
    await mkdir(stage);
    await mkdir(orig);
    await mkdir(join(runTmp, 'home'), { recursive: true, mode: 0o700 });
    const boxEnv = { PATH: '/usr/bin:/bin', LANG: 'C' };
    // 1. staging, boxed: the worktree is listed and copied inside the box (nothing of it is read by the runner)
    const copyIn = await o.exec.run(
      'bwrap',
      [
        ...stagingBoxArgs([
          { host: o.dir, at: '/w', write: false },
          { host: stage, at: '/s', write: true },
          { host: orig, at: '/o', write: true },
        ]),
        '--',
        'bash',
        '-c',
        COPY_IN,
      ],
      { cwd: '/', env: boxEnv, exactEnv: true, timeoutMs: 120_000 },
    );
    if (copyIn.exitCode !== 0)
      return refuse(
        copyIn.exitCode === 127 && /bwrap/.test(copyIn.stderr)
          ? 'the bubblewrap sandbox is not available on this workstation'
          : 'a manifest, lockfile or registry setting is not a regular file inside the worktree (a symlink out of it, or it changed while it was copied)',
      );
    const files = stagedFiles(stage);
    if (!files.includes('package.json')) return refuse('the worktree has no package.json at its root');
    // 2. the scan, on the stage
    const scan = scanWorkspaceDetailed(stage, o.allowedRegistries ?? [], o.allowNetworkConfig === true);
    const problems = scan.problems;
    // relative links that stay inside the worktree on paper: judged again with every symlink followed (nothing runs yet)
    if (!problems.length && scan.links.length) {
      const raws = [...new Set(scan.links.map((l) => l.raw))];
      if (raws.length > 2000) return refuse('too many workspace links to check');
      let outside: Set<string> | null;
      if (o.checkLinks) outside = await o.checkLinks(o.dir, raws);
      else {
        const r = await o.exec.run(
          'bwrap',
          [
            ...stagingBoxArgs([{ host: o.dir, at: '/w', write: false }]),
            '--',
            'bash',
            '-c',
            LINK_CHECK,
            'bash',
            ...raws,
          ],
          { cwd: '/', env: boxEnv, exactEnv: true, timeoutMs: 120_000 },
        );
        outside = r.exitCode === 0 ? new Set(r.stdout.split('\0').filter((x) => x !== '')) : null;
        if (r.exitCode === 127 && /bwrap/.test(r.stderr))
          return refuse('the bubblewrap sandbox is not available on this workstation');
      }
      if (!outside) return refuse('the workspace links could not be checked inside the sandbox');
      for (const l of scan.links)
        if (outside.has(l.raw)) problems.push(l.msg('link escapes the worktree (through a symbolic link)'));
    }
    if (problems.length)
      return refuse(
        `only registry packages are installed this way.\n- ${problems.slice(0, 10).join('\n- ')}`,
      );
    // 3. the install, boxed, its network only through the egress proxy
    const cacheDir = installCacheDir(o.cacheRoot, key);
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    // the owner file is written atomically (temp + rename), so a sweep never reads half of it
    const ownerTmp = join(cacheDir, `.${CACHE_OWNER_FILE}.${process.pid}.tmp`);
    await writeFile(ownerTmp, `${key}\n`, { mode: 0o600 });
    await rename(ownerTmp, join(cacheDir, CACHE_OWNER_FILE));
    await ensureSharedCaches(cacheDir);
    await mkdir(join(cacheDir, 'bun'), { recursive: true });
    await mkdir(join(cacheDir, 'corepack'), { recursive: true });
    const parent = o.parentEnv ?? process.env;
    // B2 (S1): the pin check is read here, after the staging and scan awaits, at the moment the tool is looked up
    const found = findPackageManager(plan.cmd, {
      toolchainDirs: o.toolchainDirs ?? [],
      realHome: o.realHome,
      path: parent.PATH ?? '',
      ...(o.toolGate ? { gate: o.toolGate } : {}),
      ...(o.brewDirs ? { brewDirs: o.brewDirs } : {}),
    });
    if (!found) return refuse(`${plan.cmd} is not installed on this workstation`);
    if ('refusal' in found) return refuse(found.refusal);
    const vulnerable = vulnerablePackageManager(plan.cmd, found.real);
    if (vulnerable) return refuse(vulnerable);
    // the checked real path is what runs (and what is re-opened in the box)
    const toolPath = found.real;
    const nodeExec = found.nodeExec ?? process.execPath;
    const spec = {
      runnerRoot: o.runnerRoot,
      realHome: o.realHome,
      worktrees: [stage],
      cacheRoot: cacheDir,
      runTmp,
      userSecrets: false,
      network: 'none' as const,
      dieWithParent: true,
      extraMasked: [o.realHome],
    };
    const masked = maskedPaths(spec);
    const readOnly = exactReopens({ toolPath, nodeExec, realHome: o.realHome, masked });
    const nodeReal = realpathSync(nodeExec);
    const nodeBin = join(dirname(dirname(nodeReal)), 'bin');
    const boxPath = [nodeBin, '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
    const socketPath = join(runTmp, 'egress.sock');
    proxy = await (o.startProxy ?? startEgressProxy)({
      socketPath,
      allowedHosts: [...DEFAULT_REGISTRY_HOSTS, ...(o.allowedRegistries ?? [])],
      allowedPorts: [443],
      // a private or LAN registry is reachable only when the owner listed it (installRegistries), on 443
      privateEndpoints: (o.allowedRegistries ?? []).map((h) => `${h}:443`),
    });
    const port = 18080;
    const env = installEnv({ path: boxPath, cacheRoot: cacheDir, parent, extra: plan.env, proxyPort: port });
    // REVIEW nit: `toolPath` is already the checked real path; argv, the `.js` test and `exactReopens` name this one string
    const real = toolPath;
    const argv = /\.(c|m)?js$/.test(real) ? [nodeReal, real, ...plan.args] : [real, ...plan.args];
    // the bridge: 127.0.0.1:<port> in the box -> the proxy's Unix socket (/tmp is the box's private /tmp = runTmp)
    const bridge = `socat TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/tmp/egress.sock >/dev/null 2>&1 & sleep 0.2; exec "$@"`;
    const c = sandboxCommand({ ...spec, readOnly }, ['sh', '-c', bridge, 'sh', ...argv]);
    o.log?.(`devops install for ${o.dir} (staged, sandboxed: bwrap, egress: registries only): ${line}`);
    const r = await o.exec.run(c.cmd, c.args, { cwd: stage, timeoutMs: 15 * 60_000, env, exactEnv: true });
    if (r.exitCode === 127 && /bwrap/.test(r.stderr))
      return refuse('the bubblewrap sandbox is not available on this workstation');
    if (r.exitCode !== 0)
      return {
        ok: false,
        error: `DevOps ran \`${line}\` for your worktree and it failed (exit ${r.exitCode}):\n${tail(r.stderr || r.stdout)}`,
      };
    // 4. copy-back, boxed
    const back: string[] = [];
    for (const rel of new Set([...stagedFiles(stage), ...PNP_OUTPUTS])) back.push('f', rel);
    for (const f of files.filter((x) => basename(x) === 'package.json')) back.push('m', dirname(f));
    const copyBack = await o.exec.run(
      'bwrap',
      [
        ...stagingBoxArgs([
          { host: o.dir, at: '/w', write: true },
          { host: stage, at: '/s', write: false },
          { host: orig, at: '/o', write: false },
        ]),
        '--',
        'sh',
        '-c',
        COPY_BACK,
        'sh',
        ...back,
      ],
      { cwd: '/', env: boxEnv, exactEnv: true, timeoutMs: 15 * 60_000 },
    );
    if (copyBack.exitCode !== 0)
      return {
        ok: false,
        error: `DevOps ran \`${line}\`, but the result could not be put back into your worktree (a folder there points out of it)`,
      };
    return {
      ok: true,
      result: {
        message: `DevOps ran \`${line}\` for your worktree: done. package.json and the lockfile are updated there; carry on (commit them with your change, never node_modules).`,
        command: line,
      },
    };
  } finally {
    running.delete(key);
    await proxy?.close().catch(() => undefined);
    if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
