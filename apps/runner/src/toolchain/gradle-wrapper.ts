import { createHash, randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DigestCache, rootTreeHash } from '../box/tree-hash.ts';
import { writeFileAtomic } from '../policy/store.ts';
import { gradleRoots } from './android.ts';
import { StageLockTimeoutError, withStageLock } from './stage-lock.ts';
import type { Params, RepoView } from './types.ts';
import {
  type Archive,
  defaultUserInstallDeps,
  fileDigest,
  sumFromText,
  type UserInstallDeps,
  UserInstallError,
  type UserInstallResolver,
} from './user-install.ts';

/**
 * Gradle wrapper distributions, set up by the runner (docs/RUNNER.md "Gradle wrapper distributions"). A repository with
 * `gradlew` and `gradle/wrapper/gradle-wrapper.properties` names the Gradle it needs; inside the agent sandbox the wrapper
 * cannot download it (services.gradle.org redirects to a host that is closed to shells on purpose). So the runner, outside
 * the sandbox, reads the properties as data (never runs gradlew), fetches only
 * `https://services.gradle.org/distributions/gradle-<version>-(bin|all).zip`, checks it against Gradle's published
 * sha256 and the repository's `distributionSha256Sum`, and puts it where the wrapper looks
 * (`$GRADLE_USER_HOME/wrapper/dists/<distName>/<urlHash>/`) in one rename, with the `.ok` marker written last. A
 * runner-owned record (`<stateDir>/dists.json`) holds the zip's sha256 and the unpacked tree's hash, so later checks need
 * no network and a copy an agent changed is noticed (and fetched again at shift start).
 */

export const GRADLE_WRAPPER_TOOL_ID = 'gradle-wrapper';
export const WRAPPER_PROPS = 'gradle/wrapper/gradle-wrapper.properties';
export const WRAPPER_PROPS_MAX = 64 * 1024;

/** The only address form fetched: matched on the unescaped value as written, nothing normalized first. */
export const WRAPPER_URL =
  /^https:\/\/services\.gradle\.org\/distributions\/gradle-(\d+\.\d+(?:\.\d+)?(?:-(?:rc|milestone)-\d+)?)-(bin|all)\.zip$/;

const ALLOWED = 'only https://services.gradle.org/distributions is fetched';
const RECORD_FILE = 'dists.json';
/** The wrapper's own lock file in the hash folder (`<zip>.lck`): a few bytes at most. */
const LCK_MAX = 4 * 1024;

export interface WrapperDist {
  /** Folder of the wrapper, relative to the project ('' = root); used only in messages. */
  dir: string;
  url: string;
  version: string;
  kind: 'bin' | 'all';
  /** `gradle-8.7-bin` */
  distName: string;
  /** `gradle-8.7-bin.zip` */
  zipName: string;
  /** The wrapper's hash folder name for `url`. */
  hash: string;
  /** `distributionSha256Sum`, lower-case hex. */
  repoSum?: string;
}

export type WrapperRead = { dist: WrapperDist } | { refused: string; dir: string };

/** Where the distributions go and where the runner keeps its record and locks. */
export interface WrapperHome {
  /** The agents' GRADLE_USER_HOME (`<runner root>/cache/gradle`). */
  userHome: string;
  /** Runner-owned folder, not writable by agents: the record and the locks (`<runner root>/gradle-wrapper`). */
  stateDir: string;
}

const propsPath = (dir: string): string => (dir ? `${dir}/${WRAPPER_PROPS}` : WRAPPER_PROPS);

// ------------------------------------------------------------------------------------------------ reading the file

const ESCAPES: Record<string, string> = { t: '\t', n: '\n', r: '\r', f: '\f' };

/**
 * A Java `.properties` file as data: `#`/`!` comments, the key ending at the first unescaped `=`, `:` or white space,
 * `\` continuing a line, the escapes `\t \n \r \f \uXXXX` (any other escaped character stands for itself). The last
 * value of a key counts.
 */
export function parseProperties(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = (lines[i] ?? '').replace(/^[ \t\f]+/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    // a line ending in an odd number of backslashes continues on the next (its leading white space dropped)
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && i + 1 < lines.length) {
      i++;
      line = line.slice(0, -1) + (lines[i] ?? '').replace(/^[ \t\f]+/, '');
    }
    if (/(^|[^\\])(\\\\)*\\$/.test(line)) line = line.slice(0, -1);
    let key = '';
    let j = 0;
    const take = (): string => {
      const c = line[j++] ?? '';
      if (c !== '\\') return c;
      const e = line[j++] ?? '';
      if (e === 'u') {
        const hex = line.slice(j, j + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          j += 4;
          return String.fromCharCode(Number.parseInt(hex, 16));
        }
        return 'u';
      }
      return ESCAPES[e] ?? e;
    };
    while (j < line.length && !/[=: \t\f]/.test(line[j] ?? '')) key += take();
    while (j < line.length && /[ \t\f]/.test(line[j] ?? '')) j++;
    if (line[j] === '=' || line[j] === ':') j++;
    while (j < line.length && /[ \t\f]/.test(line[j] ?? '')) j++;
    let value = '';
    while (j < line.length) value += take();
    out.set(key, value);
  }
  return out;
}

/** The wrapper's hash folder: `new BigInteger(1, md5(url)).toString(36)` (Gradle's `PathAssembler`). */
export function wrapperDistHash(url: string): string {
  return BigInt(`0x${createHash('md5').update(url, 'utf8').digest('hex')}`).toString(36);
}

/** A repository value may be echoed only when it is a short plain token. */
const token = (s: string): string | null => (/^[\w.+-]{1,40}$/.test(s) ? s : null);

/** Why an address that failed `WRAPPER_URL` is not fetched, in plain words (only safe tokens are echoed). */
export function urlRefusal(raw: string): string {
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  if (!u) return `the wrapper's distributionUrl is not a valid address; ${ALLOWED}`;
  if (u.protocol !== 'https:') {
    const scheme = token(u.protocol.replace(/:$/, ''));
    return `the wrapper asks for ${scheme ? `an ${scheme}:// address` : 'an address that is not https'}; ${ALLOWED}`;
  }
  if (u.hostname !== 'services.gradle.org') {
    const host = /^[\w.-]{1,120}$/.test(u.hostname) ? u.hostname : 'another host';
    return `the wrapper asks for a distribution from ${host}; only services.gradle.org/distributions is fetched`;
  }
  if (u.port) return `the wrapper's address names a port (:${u.port}); ${ALLOWED}`;
  if (u.username || u.password || /^https:\/\/[^/]*@/.test(raw))
    return "the wrapper's address has a user name or password in it; it is not fetched";
  if (raw.includes('?') || raw.includes('#'))
    return "the wrapper's address has a query or fragment; it is not fetched";
  if (raw.includes('..') || raw.includes('%') || raw.includes('\\'))
    return "the wrapper's address has '..' or an encoded character in its path; it is not fetched";
  const m = /^\/distributions\/([^/]+)$/.exec(u.pathname);
  const file = m?.[1];
  const named = file ? /^gradle-(.+)-(bin|all)\.zip$/.exec(file) : null;
  if (!file || !named) {
    const last = token(u.pathname.split('/').pop() ?? '');
    return `the wrapper asks for ${last ?? 'another file'}, not gradle-<version>-bin.zip or -all.zip in /distributions/`;
  }
  const v = token(named[1] ?? '');
  return v
    ? `the wrapper asks for Gradle version "${v}", which is not a plain Gradle version`
    : 'the wrapper asks for a Gradle version that is not a plain Gradle version';
}

/** The distribution a matched address names. */
export function distOf(dir: string, url: string, repoSum?: string): WrapperDist | null {
  const m = WRAPPER_URL.exec(url);
  if (!m?.[1] || !m[2]) return null;
  const kind = m[2] as 'bin' | 'all';
  const distName = `gradle-${m[1]}-${kind}`;
  return {
    dir,
    url,
    version: m[1],
    kind,
    distName,
    zipName: `${distName}.zip`,
    hash: wrapperDistHash(url),
    ...(repoSum ? { repoSum } : {}),
  };
}

const STORE_DEFAULTS: Array<[string, string]> = [
  ['distributionBase', 'GRADLE_USER_HOME'],
  ['distributionPath', 'wrapper/dists'],
  ['zipStoreBase', 'GRADLE_USER_HOME'],
  ['zipStorePath', 'wrapper/dists'],
];

/**
 * One wrapper folder. null: no wrapper to set up: no `gradlew` (a properties file alone is not a wrapper anyone runs), or
 * no properties file (such a `gradlew` stops with its own local error before any download, so there is nothing to fetch).
 */
export function readWrapper(dir: string, propsText: string | null, hasGradlew: boolean): WrapperRead | null {
  const file = propsPath(dir);
  const refuse = (why: string): WrapperRead => ({ dir, refused: `${file}: ${why}` });
  if (!hasGradlew || propsText === null) return null;
  if (Buffer.byteLength(propsText, 'utf8') > WRAPPER_PROPS_MAX)
    return refuse('the file is larger than 64 KiB; it is not read');
  const props = parseProperties(propsText);
  for (const [key, def] of STORE_DEFAULTS) {
    const v = (props.get(key) ?? def).trim();
    if (v !== def)
      return refuse(
        `the wrapper keeps its distribution somewhere else (${key} is not ${def}); only GRADLE_USER_HOME/wrapper/dists is set up`,
      );
  }
  const url = props.get('distributionUrl')?.trim();
  if (!url) return refuse('there is no distributionUrl');
  const rawSum = props.get('distributionSha256Sum')?.trim();
  if (rawSum !== undefined && rawSum !== '' && !/^[0-9a-fA-F]{64}$/.test(rawSum))
    return refuse('distributionSha256Sum is not a sha256 (64 hex digits)');
  const dist = distOf(dir, url, rawSum ? rawSum.toLowerCase() : undefined);
  return dist ? { dist } : refuse(urlRefusal(url));
}

/**
 * The wrappers of a project: the project folder and every Gradle root (`gradleRoots`, the Android detection's folders)
 * that has `gradlew`. One entry per distinct distribution (`url` plus `distributionSha256Sum`), plus every refusal.
 */
export function findWrappers(repo: RepoView): WrapperRead[] {
  const dirs = [...new Set(['', ...gradleRoots(repo).roots])];
  const out: WrapperRead[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const gradlew = dir ? `${dir}/gradlew` : 'gradlew';
    const hasGradlew = repo.files.includes(gradlew) || repo.read(gradlew, 1) !== null;
    const r = readWrapper(
      dir,
      hasGradlew ? repo.read(propsPath(dir), WRAPPER_PROPS_MAX + 1) : null,
      hasGradlew,
    );
    if (!r) continue;
    const key = 'dist' in r ? `${r.dist.url}|${r.dist.repoSum ?? ''}` : `${r.dir}|${r.refused}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** Detection params: `gradleWrappers` (`[{dir,url,sum?}]`) and `gradleWrapperRefused` (`[{dir,reason}]`), as JSON. */
export function wrapperParams(repo: RepoView): Params {
  const found = findWrappers(repo);
  const ok = found.flatMap((r) =>
    'dist' in r
      ? [{ dir: r.dist.dir, url: r.dist.url, ...(r.dist.repoSum ? { sum: r.dist.repoSum } : {}) }]
      : [],
  );
  const refused = found.flatMap((r) => ('refused' in r ? [{ dir: r.dir, reason: r.refused }] : []));
  return {
    ...(ok.length ? { gradleWrappers: JSON.stringify(ok) } : {}),
    ...(refused.length ? { gradleWrapperRefused: JSON.stringify(refused) } : {}),
  };
}

export const hasWrapperParams = (p: Params): boolean => !!(p.gradleWrappers || p.gradleWrapperRefused);

const jsonList = (s: string | undefined): unknown[] => {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** The distributions in the params, each checked again against `WRAPPER_URL` (params are never trusted as they are). */
export function wrappersOf(p: Params): WrapperDist[] {
  const out: WrapperDist[] = [];
  for (const e of jsonList(p.gradleWrappers)) {
    const o = e as { dir?: unknown; url?: unknown; sum?: unknown };
    if (typeof o.url !== 'string') continue;
    const sum = typeof o.sum === 'string' && /^[0-9a-f]{64}$/.test(o.sum) ? o.sum : undefined;
    const d = distOf(typeof o.dir === 'string' ? o.dir : '', o.url, sum);
    if (d) out.push(d);
  }
  return out;
}

/** The refusals in the params. */
export function refusedOf(p: Params): Array<{ dir: string; reason: string }> {
  return jsonList(p.gradleWrapperRefused).flatMap((e) => {
    const o = e as { dir?: unknown; reason?: unknown };
    return typeof o.reason === 'string'
      ? [{ dir: typeof o.dir === 'string' ? o.dir : '', reason: o.reason }]
      : [];
  });
}

/** Union of two params' JSON lists (two repositories, or two stacks of one). */
export function mergeWrapperList(a: string, b: string): string {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const e of [...jsonList(a), ...jsonList(b)]) {
    const k = JSON.stringify(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return JSON.stringify(out);
}

// ------------------------------------------------------------------------------------------------ verification

interface DistRecord {
  url: string;
  zipSha256: string;
  tree: string;
  at: string;
}

const recordKey = (distName: string, hash: string): string => `${distName}/${hash}`;

function readRecords(stateDir: string): Record<string, DistRecord> {
  try {
    const v: unknown = JSON.parse(readFileSync(join(stateDir, RECORD_FILE), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, DistRecord>) : {};
  } catch {
    return {};
  }
}

/** The record of a distribution the runner put in place (null: never set up, or the record is unreadable). */
export function recordOf(
  d: Pick<WrapperDist, 'distName' | 'hash' | 'url'>,
  where: WrapperHome,
): DistRecord | null {
  const r = readRecords(where.stateDir)[recordKey(d.distName, d.hash)];
  return r && r.url === d.url && typeof r.zipSha256 === 'string' && typeof r.tree === 'string' ? r : null;
}

/** Digests by stat key (an agent cannot reset ctime, so any change means reading the file again). */
const zipDigests = new Map<string, { key: string; hex: string }>();
// Made on first use, not while this file loads: tree-hash.ts imports this file back, so loading it first would
// reach here before DigestCache exists.
let treeCacheOnce: DigestCache | undefined;
const treeCache = (): DigestCache => {
  treeCacheOnce ??= new DigestCache();
  return treeCacheOnce;
};

const statKeyOf = (path: string): string => {
  const s = statSync(path, { bigint: true });
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;
};

async function zipSha(path: string): Promise<string> {
  const key = statKeyOf(path);
  const hit = zipDigests.get(path);
  if (hit && hit.key === key) return hit.hex;
  const hex = await fileDigest(path, 'sha256');
  if (statKeyOf(path) === key) zipDigests.set(path, { key, hex });
  return hex;
}

const distsDir = (where: WrapperHome, distName: string): string =>
  join(where.userHome, 'wrapper', 'dists', distName);

/** Every part from `userHome` down to `leaf` is a real folder (no link). Returns the first that is not, or null. */
function notPlainFolder(userHome: string, leaf: string): string | null {
  const parts = relative(userHome, leaf).split('/').filter(Boolean);
  let cur = userHome;
  for (const p of ['', ...parts]) {
    cur = p ? join(cur, p) : cur;
    try {
      const st = lstatSync(cur);
      if (!st.isDirectory()) return cur;
    } catch {
      return cur;
    }
  }
  return null;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string; leftover?: boolean };

/** No network: is this distribution in place and unchanged since the runner put it there? */
export async function verifyWrapperDist(d: WrapperDist, where: WrapperHome): Promise<VerifyResult> {
  const parent = distsDir(where, d.distName);
  const h = join(parent, d.hash);
  let leftover = false;
  try {
    leftover = readdirSync(parent).some((n) => n.startsWith(`.${d.hash}.partial-`));
  } catch {
    /* no folder yet */
  }
  const notSetUp: VerifyResult = leftover
    ? {
        ok: false,
        leftover: true,
        reason: `an unfinished copy of ${d.distName} was left (it is redone on the next check)`,
      }
    : { ok: false, reason: `${d.distName} is not set up yet` };
  let hst: ReturnType<typeof lstatSync> | undefined;
  try {
    hst = lstatSync(h);
  } catch {
    return notSetUp;
  }
  const changed = (what: string): VerifyResult => ({
    ok: false,
    reason: `${d.distName} was changed after the runner put it in place (${what})`,
  });
  const bad = notPlainFolder(where.userHome, parent);
  if (bad) return changed(`${bad} is not a plain folder`);
  if (!hst.isDirectory()) return changed('its folder is not a plain folder');
  const home = `gradle-${d.version}`;
  const names = readdirSync(h);
  if (!names.includes(`${d.zipName}.ok`)) return notSetUp;
  const rec = recordOf(d, where);
  if (!rec) return notSetUp;
  for (const n of names) {
    const st = lstatSync(join(h, n));
    if (n === home && st.isDirectory()) continue;
    if ((n === d.zipName || n === `${d.zipName}.ok`) && st.isFile()) continue;
    if (n === `${d.zipName}.lck` && st.isFile() && st.size <= LCK_MAX) continue;
    return changed(`unexpected ${n}`);
  }
  if (!names.includes(home)) return changed(`${home} is missing`);
  if (!names.includes(d.zipName)) return changed(`${d.zipName} is missing`);
  if ((await zipSha(join(h, d.zipName))) !== rec.zipSha256) return changed(`${d.zipName} differs`);
  const tree = rootTreeHash(join(h, home), { cache: treeCache(), budgetBytes: Number.POSITIVE_INFINITY });
  if (tree.kind !== 'ok' || tree.hash !== rec.tree) return changed(`the files in ${home} differ`);
  if (d.repoSum && d.repoSum !== rec.zipSha256)
    return {
      ok: false,
      reason: `the distribution in place does not match distributionSha256Sum in ${propsPath(d.dir)}`,
    };
  return { ok: true };
}

/** The probe of the `gradle-wrapper` tool: every distribution verified (no network, nothing of the repository run). */
export async function probeWrappers(
  p: Params,
  where: WrapperHome | undefined,
): Promise<{ ok: boolean; version?: string; output: string }> {
  const refused = refusedOf(p);
  if (refused.length) return { ok: false, output: refused.map((r) => r.reason).join('; ') };
  const dists = wrappersOf(p);
  if (!dists.length) return { ok: false, output: 'no Gradle wrapper distribution could be read' };
  if (!where) return { ok: false, output: 'not set up: this check has no runner Gradle cache' };
  const reasons: string[] = [];
  for (const d of dists) {
    const v = await verifyWrapperDist(d, where);
    if (!v.ok) reasons.push(v.reason);
  }
  const version = [...new Set(dists.map((d) => d.version))].join(', ');
  return reasons.length
    ? { ok: false, version, output: reasons.join('; ') }
    : { ok: true, version, output: '' };
}

// ------------------------------------------------------------------------------------------------ resolver

/** The resolver: one archive per distribution that does not verify, with Gradle's published sha256. */
export const gradleWrapperUserInstall =
  (where: WrapperHome): UserInstallResolver =>
  async (ctx) => {
    if (ctx.platform === 'win32') return null;
    const dists = wrappersOf(ctx.params);
    if (!dists.length)
      throw new UserInstallError('nothing to fetch: no Gradle wrapper distribution could be read');
    const archives: Archive[] = [];
    for (const d of dists) {
      if ((await verifyWrapperDist(d, where)).ok) continue;
      archives.push(await wrapperArchive(d, where, ctx.fetchText));
    }
    return { archives };
  };

/** The archive of one distribution: Gradle's published sha256, refused before any download when the repository's differs. */
export async function wrapperArchive(
  d: WrapperDist,
  where: WrapperHome,
  fetchText: (url: string) => Promise<string>,
): Promise<Archive> {
  if (!WRAPPER_URL.test(d.url)) throw new UserInstallError(urlRefusal(d.url));
  const published = sumFromText(await fetchText(`${d.url}.sha256`));
  if (!/^[0-9a-f]{64}$/.test(published))
    throw new UserInstallError(`${d.url}.sha256 does not hold a sha256; nothing was downloaded`);
  if (d.repoSum && d.repoSum !== published)
    throw new UserInstallError(
      `${propsPath(d.dir)} sets distributionSha256Sum ${d.repoSum}; Gradle publishes ${published} for ${d.zipName} (${d.url}.sha256): refused, nothing was downloaded`,
    );
  return {
    url: d.url,
    checksum: { algo: 'sha256', hex: published },
    format: 'zip',
    tool: GRADLE_WRAPPER_TOOL_ID,
    version: d.distName,
    wrapper: {
      userHome: where.userHome,
      stateDir: where.stateDir,
      dir: d.dir,
      distName: d.distName,
      hash: d.hash,
      ...(d.repoSum ? { repoSum: d.repoSum } : {}),
    },
  };
}

// ------------------------------------------------------------------------------------------------ placement

const inside = (dir: string, p: string): boolean => {
  const rel = relative(dir, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
};

const tail = (s: string): string => s.trim().split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 400);

/** Entry names of a distribution zip: all under `gradle-<version>/`, no absolute path, no `..`, no backslash. */
export function zipNamesRefusal(names: string[], version: string): string | null {
  if (!names.length) return 'the zip is empty';
  const top = `gradle-${version}`;
  for (const n of names) {
    const segs = n.replace(/\/$/, '').split('/');
    if (
      n.startsWith('/') ||
      n.includes('\\') ||
      segs.some((s) => s === '' || s === '.' || s === '..') ||
      segs[0] !== top
    )
      return `the zip has an entry outside ${top}/ (${token(n) ?? 'a path with an absolute, empty or .. part'})`;
  }
  return null;
}

/** Every entry under `dir` is a plain file or folder (a Gradle distribution holds no links). */
function linkOrSpecial(dir: string): string | null {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = lstatSync(p);
    if (st.isDirectory()) {
      const inner = linkOrSpecial(p);
      if (inner) return inner;
    } else if (!st.isFile()) return p;
  }
  return null;
}

/**
 * Puts one verified distribution into the wrapper's layout (reached from `installArchive` for an archive with `wrapper`):
 * a work folder beside the hash folder, both checksums, the entry names checked, unpacked, no links, `.ok` last, one
 * rename, then the runner's record. An unfinished copy is never taken as complete and is cleaned up on the next run.
 */
export async function placeWrapperDist(
  a: Archive,
  deps: UserInstallDeps,
  log: (l: string) => void,
): Promise<void> {
  const w = a.wrapper;
  if (!w) throw new UserInstallError('not a Gradle wrapper distribution');
  const d = distOf(w.dir, a.url, w.repoSum);
  if (!d) throw new UserInstallError(urlRefusal(a.url));
  if (d.distName !== w.distName || d.hash !== w.hash || a.version !== d.distName)
    throw new UserInstallError(`refused: the plan for ${d.distName} does not match its address`);
  const home = resolve(deps.accountHome());
  const userHome = resolve(w.userHome);
  const stateDir = resolve(w.stateDir);
  if (!isAbsolute(w.userHome) || !inside(home, userHome) || userHome === home)
    throw new UserInstallError(`refused: ${userHome} is not inside the runner account's home (${home})`);
  if (
    !isAbsolute(w.stateDir) ||
    !inside(home, stateDir) ||
    inside(userHome, stateDir) ||
    inside(stateDir, userHome)
  )
    throw new UserInstallError(`refused: ${stateDir} is not a runner-owned folder beside the Gradle cache`);
  const where: WrapperHome = { userHome, stateDir };
  const parent = distsDir(where, d.distName);
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  const bad = notPlainFolder(userHome, parent);
  if (bad) throw new UserInstallError(`refused: ${bad} is not a plain folder (a link is not followed)`);
  const locks = join(stateDir, 'locks');
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  try {
    await withStageLock(
      { stage: locks, tool: GRADLE_WRAPPER_TOOL_ID, version: `${d.distName}-${d.hash}` },
      deps.stageLock,
      log,
      () => placeLocked(a, d, where, deps, log),
    );
  } catch (err) {
    if (err instanceof StageLockTimeoutError)
      throw new UserInstallError(
        `another set-up of ${d.distName} is still running: gave up after ${Math.round(err.waitedMs / 60_000)} min waiting for ${err.lockPath}`,
      );
    throw err;
  }
}

async function placeLocked(
  a: Archive,
  d: WrapperDist,
  where: WrapperHome,
  deps: UserInstallDeps,
  log: (l: string) => void,
): Promise<void> {
  if ((await verifyWrapperDist(d, where)).ok) {
    log(`  ${d.distName}: already in place`);
    return;
  }
  const parent = distsDir(where, d.distName);
  const h = join(parent, d.hash);
  for (const n of readdirSync(parent))
    if (n.startsWith(`.${d.hash}.partial-`) || n.startsWith(`.${d.hash}.old-`)) {
      log(`  removing the unfinished ${n}`);
      rmSync(join(parent, n), { recursive: true, force: true });
    }
  const rand = randomBytes(6).toString('hex');
  let old: string | undefined;
  try {
    lstatSync(h);
    old = join(parent, `.${d.hash}.old-${rand}`);
    renameSync(h, old);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const p = join(parent, `.${d.hash}.partial-${process.pid}-${rand}`);
  mkdirSync(p, { mode: 0o755 });
  const top = `gradle-${d.version}`;
  try {
    const zip = join(p, d.zipName);
    log(`  downloading ${a.url}`);
    await deps.download(a.url, zip);
    const got = await fileDigest(zip, 'sha256');
    const expected = a.checksum.hex.toLowerCase();
    if (a.checksum.algo !== 'sha256' || got !== expected)
      throw new UserInstallError(
        `checksum mismatch: refused (${d.zipName} from services.gradle.org has sha256 ${got}; Gradle publishes ${expected} at ${a.url}.sha256); nothing was kept`,
      );
    if (d.repoSum && got !== d.repoSum)
      throw new UserInstallError(
        `checksum mismatch: refused (${d.zipName} has sha256 ${got}; ${propsPath(d.dir)} sets distributionSha256Sum ${d.repoSum}); nothing was kept`,
      );
    log('  sha256 verified');
    const list = await deps.exec.run('/usr/bin/unzip', ['-Z1', zip], { timeoutMs: 5 * 60_000 });
    if (list.exitCode !== 0)
      throw new UserInstallError(`reading ${d.zipName} failed: ${tail(list.stderr || list.stdout)}`);
    const names = list.stdout
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter(Boolean);
    const refused = zipNamesRefusal(names, d.version);
    if (refused) throw new UserInstallError(`refused: ${d.zipName}: ${refused}`);
    const r = await deps.exec.run('/usr/bin/unzip', ['-q', '-o', zip, '-d', p], { timeoutMs: 20 * 60_000 });
    if (r.exitCode !== 0)
      throw new UserInstallError(`unpacking ${d.zipName} failed: ${tail(r.stderr || r.stdout)}`);
    const link = linkOrSpecial(p);
    if (link)
      throw new UserInstallError(`refused: ${d.zipName} holds a link or special file (${relative(p, link)})`);
    const entries = readdirSync(p).sort();
    if (entries.length !== 2 || !entries.includes(top) || !lstatSync(join(p, top)).isDirectory())
      throw new UserInstallError(`refused: ${d.zipName} does not unpack to the single folder ${top}`);
    // the marker last: with it the folder is complete in the wrapper's eyes
    writeFileSync(join(p, `${d.zipName}.ok`), '');
    renameSync(p, h);
    const tree = rootTreeHash(join(h, top), { cache: treeCache(), budgetBytes: Number.POSITIVE_INFINITY });
    if (tree.kind !== 'ok') throw new UserInstallError(`${d.distName}: its files could not be hashed`);
    zipDigests.set(join(h, d.zipName), { key: statKeyOf(join(h, d.zipName)), hex: got });
    const records = readRecords(where.stateDir);
    records[recordKey(d.distName, d.hash)] = {
      url: d.url,
      zipSha256: got,
      tree: tree.hash,
      at: new Date().toISOString(),
    };
    writeFileAtomic(join(where.stateDir, RECORD_FILE), `${JSON.stringify(records, null, 2)}\n`, 0o600);
    log(`  ${d.distName}: in place in ${h}`);
  } finally {
    // an unverified old copy is never put back: the wrapper finds either nothing or the verified copy
    rmSync(p, { recursive: true, force: true });
    if (old) rmSync(old, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------------ shift start

/**
 * The shift-start check (R6): every wrapper of the checkout verified again (no network when it is in place). One that
 * changed and that the runner set up before is fetched again (with the sha256 recorded then); one never set up, or
 * refused, is not fetched: the returned note tells the agent. null: nothing to say.
 */
export async function recheckWrappers(
  repo: RepoView,
  where: WrapperHome,
  log: (l: string) => void,
  deps: UserInstallDeps = defaultUserInstallDeps(),
): Promise<string | null> {
  const notes: string[] = [];
  for (const r of findWrappers(repo)) {
    if ('refused' in r) {
      notes.push(`${r.refused}; so ./gradlew cannot start in the sandbox`);
      continue;
    }
    const d = r.dist;
    const v = await verifyWrapperDist(d, where);
    if (v.ok) continue;
    const rec = recordOf(d, where);
    if (!rec) {
      notes.push(
        `The Gradle wrapper's distribution ${d.distName} is not set up on this computer, so ./gradlew cannot start in the sandbox; ask DevOps to run the environment check.`,
      );
      continue;
    }
    log(`gradle wrapper: ${v.reason}; fetching ${d.distName} again`);
    try {
      await placeWrapperDist(
        {
          url: d.url,
          checksum: { algo: 'sha256', hex: rec.zipSha256 },
          format: 'zip',
          tool: GRADLE_WRAPPER_TOOL_ID,
          version: d.distName,
          wrapper: {
            userHome: where.userHome,
            stateDir: where.stateDir,
            dir: d.dir,
            distName: d.distName,
            hash: d.hash,
            ...(d.repoSum ? { repoSum: d.repoSum } : {}),
          },
        },
        deps,
        log,
      );
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      log(`gradle wrapper: ${d.distName} could not be set up again: ${why}`);
      notes.push(
        `The Gradle wrapper's distribution ${d.distName} could not be set up again (${why.slice(0, 300)}), so ./gradlew may not start in the sandbox; ask DevOps to run the environment check.`,
      );
    }
  }
  return notes.length ? notes.join('\n') : null;
}
