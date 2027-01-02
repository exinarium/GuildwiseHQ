import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { sha256Hex } from '../graph/sha256.ts';
import type { RecipeInspectResult } from './protocol.ts';
import { type BundleEntry, bundleHash, SECRET_NAME } from './recipe.ts';

/**
 * CI checks per repository. One file per repository of the project, kept in the project vault under `delivery/ci/`
 * (`delivery/ci/<slug>.yml`). That sub-folder is reserved: it is not part of the recipe bundle (its hash, its lint and the
 * deploy export ignore it), recipe writes keep it, and each file is approved by the Owner on its own sha256.
 * A job names secrets; it never holds them, and a name is only a request until the Owner grants it for that job.
 */

export const CI_DIR = 'ci';
export const CI_VERSION = 1;
export const CI_SERVICE_KINDS = ['postgres'] as const;
export const CI_POSTGRES_VERSIONS = ['14', '15', '16', '17', '18'] as const;
export const CI_MAX_FILES = 50;

const RepoRelPath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (p) => !p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..') && !/^[A-Za-z]:/.test(p),
    { message: 'a folder inside the repository (no leading slash, no ..)' },
  );

export const CI_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/**
 * Variables a job or step cannot set: the sandbox's own (PATH, HOME, …), and every name that changes how a process starts
 * (the loader's LD_*, the shell's BASH_ENV/ENV/IFS, interpreter start-up hooks) or the runner's and git's own settings.
 * CI variables reach only the sandbox (bwrap `--setenv` over fd 3); this list is a second line of defence. It also
 * refuses glibc's loader and UNSECURE_ENVVARS names too (see `isGlibcUnsafeEnv`).
 * The same names a toolchain may not set.
 */
const CI_RESERVED_ENV_RE =
  /^(PATH|HOME|PWD|USERPROFILE|TMP|TMPDIR|TEMP|SHELL|USER|LOGNAME|IFS|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|RUBYLIB|LD_.*|DYLD_.*|AOM_.*|CLAUDE.*|ANTHROPIC.*|GIT_.*|NPM_CONFIG_.*|npm_config_.*|NUGET_.*|DOTNET_CLI_HOME)$/;

/** glibc variables that change how any process loads or allocates (ld.so, iconv, locales, malloc). `MALLOC_` is a prefix. */
export const GLIBC_LOADER_ENV = ['GLIBC_TUNABLES', 'GCONV_PATH', 'LOCPATH'] as const;
export const GLIBC_LOADER_ENV_PREFIXES = ['MALLOC_'] as const;
/** The rest of glibc's UNSECURE_ENVVARS: message catalogs, resolver, time zone, getconf. */
export const GLIBC_UNSECURE_ENV = [
  'NLSPATH',
  'HOSTALIASES',
  'RES_OPTIONS',
  'LOCALDOMAIN',
  'TZDIR',
  'GETCONF_DIR',
] as const;

export function isGlibcLoaderEnv(name: string): boolean {
  return (
    (GLIBC_LOADER_ENV as readonly string[]).includes(name) ||
    GLIBC_LOADER_ENV_PREFIXES.some((p) => name.startsWith(p))
  );
}

/** Every glibc variable a CI job or a toolchain may not set. */
export function isGlibcUnsafeEnv(name: string): boolean {
  return isGlibcLoaderEnv(name) || (GLIBC_UNSECURE_ENV as readonly string[]).includes(name);
}

/** True when a job or step may not set this variable (see `CI_RESERVED_ENV_RE` and `isGlibcUnsafeEnv`). */
export function isCiReservedEnv(name: string): boolean {
  return CI_RESERVED_ENV_RE.test(name) || isGlibcUnsafeEnv(name);
}

/**
 * True when the test Postgres URL may not go in this variable. The runner creates that value itself (never repository
 * text), so only the names that change how a process starts matter; an AOM_* name (such as AOM_TEST_DB_URL) is allowed.
 */
export function isCiReservedUrlEnv(name: string): boolean {
  return isCiReservedEnv(name) && !name.startsWith('AOM_');
}
export const CI_MAX_ENV = 40;

const CiEnvSchema = z
  .record(
    z.string().regex(CI_ENV_NAME, 'a variable name is letters, digits and _'),
    z.string().max(2000, 'a variable value is at most 2000 characters'),
  )
  .refine((e) => Object.keys(e).length <= CI_MAX_ENV, `at most ${CI_MAX_ENV} variables`);

const CiStepSchema = z.strictObject({
  name: z.string().trim().min(1, 'a step needs a name').max(80, 'a step name is at most 80 characters'),
  workdir: RepoRelPath.optional(),
  env: CiEnvSchema.optional(),
  run: z
    .string()
    .max(4000, 'the command is longer than 4000 characters')
    .refine((s) => s.trim().length > 0, 'the command is empty'),
});

const CiPostgresSchema = z.strictObject({
  kind: z.literal('postgres'),
  version: z.enum(CI_POSTGRES_VERSIONS).default('16'),
  database: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,62}$/, 'a database name is lower case letters, digits and _')
    .default('test'),
  urlEnv: z.string().regex(SECRET_NAME, 'the variable name is UPPER_SNAKE_CASE').default('DATABASE_URL'),
});

const CiServiceSchema = z.discriminatedUnion('kind', [CiPostgresSchema]);

const CiJobSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, 'a job needs a name')
    .max(60, 'a job name is at most 60 characters')
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/, 'a job name is letters, digits, spaces and . _ ( ) -'),
  workdir: RepoRelPath.optional(),
  env: CiEnvSchema.optional(),
  timeoutMin: z.number().int().min(1).max(360).optional(),
  services: z.array(CiServiceSchema).max(3).default([]),
  secrets: z.array(z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE')).max(20).default([]),
  steps: z.array(CiStepSchema).min(1, 'a job needs at least one step').max(50),
});

export const CiDefinitionSchema = z.strictObject({
  version: z.literal(CI_VERSION),
  repo: z.string().min(1).max(400),
  jobs: z.array(CiJobSchema).min(1, 'add at least one job').max(20),
});

export type CiDefinition = z.output<typeof CiDefinitionSchema>;
export type CiJob = CiDefinition['jobs'][number];
export type CiStep = CiJob['steps'][number];
export type CiService = CiJob['services'][number];

export type CiParse = { ok: true; definition: CiDefinition } | { ok: false; error: string };

const MAX_ERROR = 800;

/** A plain-words location for a zod issue path: `job "test", step 2 ("Run tests")`. */
function where(raw: unknown, path: readonly PropertyKey[]): string {
  const r = raw as { jobs?: unknown } | null;
  if (path[0] !== 'jobs' || typeof path[1] !== 'number') return path.length ? String(path.join('.')) : '';
  const jobs = Array.isArray(r?.jobs) ? r.jobs : [];
  const job = jobs[path[1]] as { name?: unknown; steps?: unknown; services?: unknown } | undefined;
  const jobLabel =
    typeof job?.name === 'string' && job.name.trim() ? `job "${job.name.trim()}"` : `job ${path[1] + 1}`;
  const field = path[2];
  if (field === undefined) return jobLabel;
  if (field === 'steps' && typeof path[3] === 'number') {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const step = steps[path[3]] as { name?: unknown } | undefined;
    const stepName = typeof step?.name === 'string' && step.name.trim() ? ` ("${step.name.trim()}")` : '';
    return `${jobLabel}, step ${path[3] + 1}${stepName}`;
  }
  if (field === 'services' && typeof path[3] === 'number') return `${jobLabel}, service ${path[3] + 1}`;
  if (field === 'secrets' && typeof path[3] === 'number') return `${jobLabel}, secret ${path[3] + 1}`;
  return `${jobLabel}, ${String(field)}`;
}

function unknownServiceKind(raw: unknown, path: readonly PropertyKey[]): string | null {
  if (
    path[0] !== 'jobs' ||
    path[2] !== 'services' ||
    typeof path[1] !== 'number' ||
    typeof path[3] !== 'number'
  )
    return null;
  const jobs = (raw as { jobs?: unknown[] } | null)?.jobs;
  const svc = (Array.isArray(jobs) ? (jobs[path[1]] as { services?: unknown[] })?.services : undefined)?.[
    path[3]
  ] as { kind?: unknown } | undefined;
  if (svc && typeof svc === 'object' && svc.kind !== 'postgres')
    return `unknown service "${String(svc.kind ?? '')}": only a test Postgres (kind: postgres) is supported`;
  return null;
}

/** The same checks on an object (an API body or parsed YAML), with plain messages. Never throws. */
export function validateCiDefinition(input: unknown): CiParse {
  const r = CiDefinitionSchema.safeParse(input);
  if (!r.success) {
    const msgs: string[] = [];
    for (const i of r.error.issues) {
      const svc = unknownServiceKind(input, i.path);
      const at = where(input, i.path);
      let message = svc ?? i.message;
      if (i.code === 'unrecognized_keys') message = `unknown field ${i.keys.map((k) => `"${k}"`).join(', ')}`;
      const line = at ? `${at}: ${message}` : message;
      if (!msgs.includes(line)) msgs.push(line);
    }
    return { ok: false, error: msgs.join('; ').slice(0, MAX_ERROR) };
  }
  const def = r.data;
  const seen = new Set<string>();
  for (const job of def.jobs) {
    const key = job.name.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `job "${job.name}" is listed twice` };
    seen.add(key);
    const dupSecret = job.secrets.find((s, i) => job.secrets.indexOf(s) !== i);
    if (dupSecret) return { ok: false, error: `job "${job.name}" asks for the secret ${dupSecret} twice` };
    // secrets and the test Postgres URL are variables of the step's process too
    const reservedSecret = job.secrets.find(isCiReservedEnv);
    if (reservedSecret)
      return {
        ok: false,
        error: `job "${job.name}": the secret ${reservedSecret} has a name the Guildwise app manages: rename it`,
      };
    const reservedUrl = job.services.find((s) => isCiReservedUrlEnv(s.urlEnv));
    if (reservedUrl)
      return {
        ok: false,
        error: `job "${job.name}": the test Postgres URL cannot go in ${reservedUrl.urlEnv}, a variable the Guildwise app manages`,
      };
    if (job.services.filter((s) => s.kind === 'postgres').length > 1)
      return { ok: false, error: `job "${job.name}" has two test Postgres services: one is enough` };
    const envProblem = (env: Record<string, string> | undefined, at: string): string | null => {
      for (const name of Object.keys(env ?? {})) {
        if (isCiReservedEnv(name))
          return `${at}: the variable ${name} is managed by the Guildwise app and cannot be set in CI checks`;
        if (job.secrets.includes(name))
          return `${at}: the variable ${name} has the name of a secret the job asks for`;
        if (job.services.some((s) => s.urlEnv === name))
          return `${at}: the variable ${name} is given by the test Postgres`;
      }
      return null;
    };
    const jobEnv = envProblem(job.env, `job "${job.name}"`);
    if (jobEnv) return { ok: false, error: jobEnv };
    for (const [i, step] of job.steps.entries()) {
      const stepEnv = envProblem(step.env, `job "${job.name}", step ${i + 1} ("${step.name}")`);
      if (stepEnv) return { ok: false, error: stepEnv };
    }
  }
  return { ok: true, definition: def };
}

/** Parses a `delivery/ci/<slug>.yml` text. Never throws. */
export function parseCiDefinition(text: string): CiParse {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return {
      ok: false,
      error: `the CI checks are not valid YAML: ${err instanceof Error ? err.message : String(err)}`.slice(
        0,
        MAX_ERROR,
      ),
    };
  }
  if (!raw || typeof raw !== 'object')
    return { ok: false, error: 'the CI checks file is empty or not a list of jobs' };
  return validateCiDefinition(raw);
}

/** Variables with sorted keys, or undefined when there are none (so a file without variables keeps its bytes). */
function envOut(env: Record<string, string> | undefined): Record<string, string> | undefined {
  const keys = Object.keys(env ?? {}).sort();
  if (!keys.length || !env) return undefined;
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = env[k] as string;
  return out;
}

/** Fixed key order and defaults written out: the same definition always gives the same bytes (and the same hash). */
export function serializeCiDefinition(def: CiDefinition): string {
  const doc = {
    version: CI_VERSION,
    repo: def.repo,
    jobs: def.jobs.map((j) => ({
      name: j.name,
      ...(j.workdir ? { workdir: j.workdir } : {}),
      ...(envOut(j.env) ? { env: envOut(j.env) } : {}),
      ...(j.timeoutMin !== undefined ? { timeoutMin: j.timeoutMin } : {}),
      ...(j.services.length
        ? {
            services: j.services.map((s) => ({
              kind: s.kind,
              version: s.version,
              database: s.database,
              urlEnv: s.urlEnv,
            })),
          }
        : {}),
      ...(j.secrets.length ? { secrets: [...j.secrets] } : {}),
      steps: j.steps.map((s) => ({
        name: s.name,
        ...(s.workdir ? { workdir: s.workdir } : {}),
        ...(envOut(s.env) ? { env: envOut(s.env) } : {}),
        run: s.run,
      })),
    })),
  };
  return `# CI checks for ${def.repo}. Edit them on the Environments page; any change needs the Owner's approval.\n${stringifyYaml(doc, { lineWidth: 0 })}`;
}

/** The file's hash: sha256 of its bytes (the same per-file hash as a recipe bundle entry). */
export const ciFileHash = (content: string): string => sha256Hex(content);

/** `acme/web` -> `acme__web`. */
export const ciSlug = (repoName: string): string =>
  repoName
    .toLowerCase()
    .split('/')
    .map((part) => part.replace(/[^a-z0-9._-]/g, '-'))
    .join('__');

/** The file of a repository, relative to `delivery/`: `acme/web` -> `ci/acme__web.yml`. */
export const ciFilePath = (repoName: string): string => `${CI_DIR}/${ciSlug(repoName)}.yml`;

/** A path (relative to `delivery/`) inside the reserved CI folder. */
export const isCiPath = (path: string): boolean => path === CI_DIR || path.startsWith(`${CI_DIR}/`);

/** The exact form a CI file path must have. */
export const CI_FILE_PATH = /^ci\/[a-z0-9._-]+\.yml$/;

/**
 * An inspect result from a runner that does not know the reserved `ci/` folder: drop its files and lint items and recompute
 * the recipe hash, so the recipe neither drifts nor reports `no_recipe` because of CI checks.
 */
export function withoutCiFiles(inspect: RecipeInspectResult): RecipeInspectResult {
  if (!inspect.ok) return inspect;
  if (!inspect.files.some((f) => isCiPath(f.path))) return inspect;
  const files = inspect.files.filter((f) => !isCiPath(f.path));
  const lint = inspect.lint.filter((l) => {
    const p = (l as { path?: unknown } | null)?.path;
    return !(typeof p === 'string' && isCiPath(p));
  });
  const hash = bundleHash(files.map((f): BundleEntry => ({ path: f.path, mode: f.mode, sha256: f.sha256 })));
  if (!files.length) {
    const { parseError: _p, setup: _s, ...rest } = inspect;
    return { ...rest, present: false, recipe: null, lint: [], files: [], hash };
  }
  return { ...inspect, files, lint, hash };
}

const envKey = (env: Record<string, string> | undefined) =>
  Object.keys(env ?? {})
    .sort()
    .map((k) => `${k}=${env?.[k]}`)
    .join('\0');
const stepKey = (s: CiStep) => `${s.name}\0${s.workdir ?? ''}\0${envKey(s.env)}\0${s.run}`;

/** Names only: a value is never put in a change line. */
function envChanges(
  n: string,
  a: Record<string, string> | undefined,
  o: Record<string, string> | undefined,
): string[] {
  const out: string[] = [];
  const av = a ?? {};
  const ov = o ?? {};
  for (const k of Object.keys(ov).sort()) {
    if (!(k in av)) out.push(`Job ${n}: variable ${k} set`);
    else if (av[k] !== ov[k]) out.push(`Job ${n}: variable ${k} changed`);
  }
  for (const k of Object.keys(av).sort()) if (!(k in ov)) out.push(`Job ${n}: variable ${k} removed`);
  return out;
}
const svcText = (s: CiService) => `test Postgres ${s.version}`;

/** Plain-words changes between the approved and the observed definition, for the approval view. */
export function ciDiff(approved: CiDefinition | null, observed: CiDefinition | null): string[] {
  if (!approved && !observed) return [];
  if (!approved) return ['New CI checks'];
  if (!observed) return ['The CI checks were removed'];
  const out: string[] = [];
  if (approved.repo !== observed.repo)
    out.push(`Repository changed from ${approved.repo} to ${observed.repo}`);
  const byName = (d: CiDefinition) => new Map(d.jobs.map((j) => [j.name.toLowerCase(), j]));
  const a = byName(approved);
  const o = byName(observed);
  for (const [k, j] of o) if (!a.has(k)) out.push(`New job ${j.name}`);
  for (const [k, j] of a) if (!o.has(k)) out.push(`Job ${j.name} removed`);
  for (const [k, oj] of o) {
    const aj = a.get(k);
    if (!aj) continue;
    const n = oj.name;
    if ((aj.workdir ?? '') !== (oj.workdir ?? ''))
      out.push(`Job ${n}: working folder changed to ${oj.workdir ?? 'the repository root'}`);
    if (aj.timeoutMin !== oj.timeoutMin)
      out.push(
        `Job ${n}: timeout changed to ${oj.timeoutMin === undefined ? 'the default' : `${oj.timeoutMin} min`}`,
      );
    out.push(...envChanges(n, aj.env, oj.env));
    const as = aj.services.map(svcText).join(', ');
    const os = oj.services.map(svcText).join(', ');
    if (as !== os) out.push(`Job ${n}: services changed to ${os || 'none'}`);
    for (const s of oj.secrets) if (!aj.secrets.includes(s)) out.push(`Job ${n}: asks for secret ${s}`);
    for (const s of aj.secrets)
      if (!oj.secrets.includes(s)) out.push(`Job ${n}: no longer asks for secret ${s}`);
    const max = Math.max(aj.steps.length, oj.steps.length);
    if (aj.steps.map(stepKey).join('\n') === oj.steps.map(stepKey).join('\n')) continue;
    for (let i = 0; i < max; i++) {
      const as1 = aj.steps[i];
      const os1 = oj.steps[i];
      if (!as1 && os1) out.push(`Job ${n}: step ${i + 1} (${os1.name}) added`);
      else if (as1 && !os1) out.push(`Job ${n}: step ${i + 1} (${as1.name}) removed`);
      else if (as1 && os1) {
        if (as1.name !== os1.name) out.push(`Job ${n}: step ${i + 1} renamed to ${os1.name}`);
        if ((as1.workdir ?? '') !== (os1.workdir ?? ''))
          out.push(`Job ${n}: step ${i + 1} folder changed to ${os1.workdir ?? 'the job folder'}`);
        if (envKey(as1.env) !== envKey(os1.env)) out.push(`Job ${n}: step ${i + 1} variables changed`);
        if (as1.run !== os1.run) out.push(`Job ${n}: step ${i + 1} command changed`);
      }
    }
  }
  return out.length ? out : ['The file changed (formatting only)'];
}

export interface CiLintItem {
  level: 'error' | 'warn';
  code: 'ci_parse_error' | 'ci_secret_in_file' | 'ci_repo_mismatch' | 'ci_secret_requested';
  message: string;
  path?: string;
  job?: string;
}

export interface CiLintInput {
  path: string;
  definition: CiDefinition | null;
  parseError?: string | null | undefined;
  secret?: string | null | undefined;
  /** The repository this file belongs to, when known. */
  repoName?: string | null | undefined;
  /** Granted secret names per job, when known: a requested one without a grant is a warning. */
  grants?: ReadonlyArray<{ job: string; secret: string }> | undefined;
}

export function lintCiDefinition(i: CiLintInput): CiLintItem[] {
  const out: CiLintItem[] = [];
  if (i.secret)
    out.push({
      level: 'error',
      code: 'ci_secret_in_file',
      path: i.path,
      message: `${i.path} contains ${i.secret}: CI checks name their secrets and never hold them`,
    });
  if (i.parseError) out.push({ level: 'error', code: 'ci_parse_error', path: i.path, message: i.parseError });
  if (!i.definition) return out;
  if (i.repoName && ciFilePath(i.definition.repo) !== i.path)
    out.push({
      level: 'error',
      code: 'ci_repo_mismatch',
      path: i.path,
      message: `${i.path} says it is for ${i.definition.repo}, but the file belongs to ${i.repoName}`,
    });
  for (const job of i.definition.jobs)
    for (const s of job.secrets)
      if (!i.grants?.some((g) => g.job === job.name && g.secret === s))
        out.push({
          level: 'warn',
          code: 'ci_secret_requested',
          path: i.path,
          job: job.name,
          message: `job "${job.name}" asks for the secret ${s}: it needs the Owner's grant`,
        });
  return out;
}
