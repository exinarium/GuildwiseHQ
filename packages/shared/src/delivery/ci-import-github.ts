import { parseDocument } from 'yaml';
import {
  CI_ENV_NAME,
  CI_MAX_ENV,
  type CI_POSTGRES_VERSIONS,
  type CiJob,
  type CiStep,
  isCiReservedEnv,
  isCiReservedUrlEnv,
} from './ci.ts';
import type {
  CiImportDraft,
  CiImporter,
  CiImportFileSummary,
  CiImportItem,
  CiImportJobDraft,
  CiImportKind,
  CiSourceFile,
} from './ci-import.ts';
import { findSecret, SECRET_NAME } from './recipe.ts';

/**
 * GitHub Actions: `.github/workflows/*.yml` into CI checks. Each workflow job becomes a job, each `run:` step a step. What
 * cannot be mapped is listed: a blocking item (the step is not imported, `countsStep: true`) or a note (the step or job is
 * imported, check it). The file text is never copied into an item; only references (`secrets.NPM_TOKEN`) are named.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const EXPR = /\$\{\{([\s\S]*?)\}\}/g;
const hasExpr = (s: string) => /\$\{\{/.test(s);
const MATRIX_CAP = 256;
const STEP_NAME_MAX = 80;
const RUN_MAX = 4000;
const ENV_VALUE_MAX = 2000;
const CI_TRIGGERS = ['push', 'pull_request', 'pull_request_target', 'merge_group'];
const GITHUB_FILES = /\$\{?GITHUB_(OUTPUT|ENV|PATH|STEP_SUMMARY|STATE)\b/;
const GITHUB_VARS = /\$\{?((?:GITHUB|RUNNER)_[A-Z0-9_]+)/g;
const SUDO = /\bsudo\s/;
const POSTGRES_IMAGE = /^(?:docker\.io\/)?(?:library\/)?postgres(?::([^@\s]+))?(?:@sha256:[0-9a-f]+)?$/i;
const DB_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const TOOLCHAIN = "the private space uses the computer's toolchains: check the version matches";
/** Actions that only prepare what Guildwise already provides. Every other action needs the Owner's decision. */
export const SKIPPABLE_ACTIONS: ReadonlyArray<{ prefix: string; exact: boolean; reason: string }> = [
  { prefix: 'actions/checkout', exact: true, reason: 'Guildwise checks out the commit itself' },
  { prefix: 'actions/setup-', exact: false, reason: TOOLCHAIN },
  { prefix: 'pnpm/action-setup', exact: true, reason: TOOLCHAIN },
  { prefix: 'oven-sh/setup-bun', exact: true, reason: TOOLCHAIN },
  { prefix: 'astral-sh/setup-uv', exact: true, reason: TOOLCHAIN },
  { prefix: 'actions/cache', exact: true, reason: 'the private space keeps its own caches' },
];

function skippableAction(uses: string): string | null {
  const name = uses.split('@')[0]?.toLowerCase() ?? '';
  for (const a of SKIPPABLE_ACTIONS)
    if (a.exact ? name === a.prefix : name.startsWith(a.prefix)) return a.reason;
  return null;
}

/** `secrets.X` / `vars.X` / other references inside a text, by kind. Names only. */
function references(text: string): Array<{ kind: CiImportKind; ref: string }> {
  const out: Array<{ kind: CiImportKind; ref: string }> = [];
  for (const m of text.matchAll(EXPR)) {
    const inner = (m[1] ?? '').trim();
    const secret = inner.match(/\bsecrets\.([A-Za-z0-9_]+)/);
    const vars = inner.match(/\bvars\.([A-Za-z0-9_]+)/);
    if (secret) out.push({ kind: 'secret_ref', ref: `secrets.${secret[1]}` });
    else if (vars) out.push({ kind: 'vars_ref', ref: `vars.${vars[1]}` });
    else out.push({ kind: 'expression', ref: inner.slice(0, 80) });
  }
  return out;
}

function refDetail(r: { kind: CiImportKind; ref: string }): string {
  if (r.kind === 'secret_ref') return `uses ${r.ref}: grant a secret to the job and read it as a variable`;
  if (r.kind === 'vars_ref') return `uses ${r.ref}, a GitHub variable: give it a literal value`;
  return `uses the GitHub expression \${{ ${r.ref} }}, which only GitHub Actions can evaluate`;
}

type Combo = Record<string, unknown>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const comboText = (c: Combo) =>
  Object.entries(c)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ');

/** The matrix combinations GitHub would run, or null when the matrix is an expression. */
function expandMatrix(matrix: unknown): Combo[] | null {
  if (matrix === undefined) return [{}];
  if (!isObj(matrix)) return null;
  const keys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude');
  let combos: Combo[] = [{}];
  for (const k of keys) {
    const vals = matrix[k];
    if (!Array.isArray(vals)) return null;
    const next: Combo[] = [];
    for (const c of combos) for (const v of vals) if (next.length < MATRIX_CAP) next.push({ ...c, [k]: v });
    combos = next;
  }
  if (!keys.length) combos = [];
  const exclude = matrix.exclude;
  if (Array.isArray(exclude))
    combos = combos.filter(
      (c) => !exclude.some((e) => isObj(e) && Object.entries(e).every(([k, v]) => same(c[k], v))),
    );
  else if (exclude !== undefined) return null;
  const include = matrix.include;
  if (Array.isArray(include)) {
    const base = combos.map((c) => ({ ...c }));
    for (const e of include) {
      if (!isObj(e)) continue;
      const original = Object.keys(e).filter((k) => keys.includes(k));
      const matches = base.length
        ? combos.filter((c, i) => i < base.length && original.every((k) => same(c[k], e[k])))
        : [];
      if (matches.length) for (const c of matches) Object.assign(c, e);
      else if (combos.length < MATRIX_CAP) combos.push({ ...e });
    }
  } else if (include !== undefined) return null;
  return combos.length ? combos : [{}];
}

/** Replace `${{ matrix.k }}` with the combination's value (only plain values). */
function substMatrix(text: string, combo: Combo): string {
  return text.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (all, k: string) => {
    const v = combo[k];
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : all;
  });
}

const literal = (v: unknown): string | null =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;

function normWorkdir(raw: string): { ok: true; path: string | undefined } | { ok: false } {
  if (hasExpr(raw)) return { ok: false };
  let p = raw.trim().replace(/\/+$/, '');
  while (p.startsWith('./')) p = p.slice(2);
  if (p === '' || p === '.') return { ok: true, path: undefined };
  if (
    p.startsWith('/') ||
    p.split('/').includes('..') ||
    p.length > 200 ||
    /^[A-Za-z]:/.test(p) ||
    p.includes('\\') ||
    p.includes('\0')
  )
    return { ok: false };
  return { ok: true, path: p };
}

function triggerNames(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.filter((t): t is string => typeof t === 'string');
  if (isObj(on)) return Object.keys(on);
  return [];
}

function postgresVersion(tag: string | undefined): {
  version: (typeof CI_POSTGRES_VERSIONS)[number];
  guessed: boolean;
} {
  const major = tag ? Number.parseInt(tag, 10) : Number.NaN;
  if (Number.isNaN(major)) return { version: '18', guessed: tag !== undefined && tag !== 'latest' };
  if (major < 14) return { version: '14', guessed: true };
  if (major > 18) return { version: '18', guessed: true };
  return { version: String(major) as (typeof CI_POSTGRES_VERSIONS)[number], guessed: false };
}

function errorText(file: string, err: unknown): string {
  const e = err as { message?: unknown; linePos?: Array<{ line: number; col: number }> };
  const first = String(e?.message ?? err).split('\n')[0] ?? '';
  const msg = first.replace(/ at line \d+, column \d+:?\s*$/, '');
  const pos = e?.linePos?.[0];
  const base = file.split('/').pop() ?? file;
  return (pos ? `${base} line ${pos.line}, column ${pos.col}: ${msg}` : `${base}: ${msg}`).slice(0, 300);
}

/** Order jobs so a job comes after the jobs it needs (stable; a cycle keeps the file order). */
function orderByNeeds(ids: string[], needsOf: (id: string) => string[]): string[] {
  const placed: string[] = [];
  const left = [...ids];
  while (left.length) {
    const i = left.findIndex((id) => needsOf(id).every((n) => !ids.includes(n) || placed.includes(n)));
    const [next] = left.splice(i === -1 ? 0 : i, 1);
    if (next !== undefined) placed.push(next);
  }
  return placed;
}

function parseFile(f: CiSourceFile, out: CiImportDraft): void {
  const summary: CiImportFileSummary = { path: f.path, jobs: 0, steps: 0, importedSteps: 0, triggers: [] };
  out.files.push(summary);
  const fileError = (error: string) => {
    summary.error = error;
    out.items.push({
      decision: 'skipped',
      kind: 'parse_error',
      file: f.path,
      job: null,
      step: null,
      stepIndex: null,
      detail: `${error}. Its steps are not counted.`,
      countsStep: false,
    });
  };
  let wf: unknown;
  try {
    const doc = parseDocument(f.text, { uniqueKeys: true, prettyErrors: true });
    if (doc.errors.length) {
      fileError(errorText(f.path, doc.errors[0]));
      return;
    }
    wf = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    fileError(errorText(f.path, err));
    return;
  }
  if (!isObj(wf) || !isObj(wf.jobs)) {
    fileError('not a GitHub Actions workflow: there is no jobs: section');
    return;
  }

  const wfJobs = wf.jobs;
  const ids = Object.keys(wfJobs);
  summary.jobs = ids.length;
  summary.triggers = triggerNames(wf.on);
  const item = (i: Omit<CiImportItem, 'file'>) => out.items.push({ file: f.path, ...i });
  if (!summary.triggers.some((t) => CI_TRIGGERS.includes(t)))
    item({
      decision: 'needs_decision',
      kind: 'trigger',
      job: null,
      step: null,
      stepIndex: null,
      detail: `runs in GitHub only on ${summary.triggers.join(', ') || 'no trigger'}: remove its jobs if they are not CI`,
      countsStep: false,
    });

  const wfDefaults = isObj(wf.defaults) && isObj(wf.defaults.run) ? wf.defaults.run : {};
  const wfEnv = isObj(wf.env) ? wf.env : {};
  const needsOf = (id: string): string[] => {
    const n = (wfJobs[id] as Obj | undefined)?.needs;
    return typeof n === 'string'
      ? [n]
      : Array.isArray(n)
        ? n.filter((x): x is string => typeof x === 'string')
        : [];
  };

  for (const id of orderByNeeds(ids, needsOf)) {
    const raw = wfJobs[id];
    const job: Obj = isObj(raw) ? raw : {};
    const jobItem = (decision: CiImportItem['decision'], kind: CiImportKind, detail: string) =>
      item({ decision, kind, job: id, step: null, stepIndex: null, detail, countsStep: false });

    if (typeof job.uses === 'string') {
      jobItem(
        'needs_decision',
        'reusable_workflow',
        `calls the reusable workflow ${job.uses}: add its steps by hand`,
      );
      continue;
    }
    const rawSteps = Array.isArray(job.steps) ? job.steps : [];
    summary.steps += rawSteps.length;

    // Matrix.
    const strategy = isObj(job.strategy) ? job.strategy : {};
    const combos = expandMatrix(strategy.matrix);
    const combo: Combo = combos?.[0] ?? {};
    if (!combos)
      jobItem(
        'needs_decision',
        'matrix',
        'the matrix is an expression: steps that use matrix values are not imported',
      );
    else
      for (const c of combos.slice(1))
        jobItem(
          'needs_decision',
          'matrix',
          `${comboText(c)} is not proposed (only the first combination is)`,
        );

    // Name.
    const rawName = typeof job.name === 'string' ? substMatrix(job.name, combo) : null;
    const name = rawName && !hasExpr(rawName) ? rawName : id;

    // Defaults.
    const jobDefaults = isObj(job.defaults) && isObj(job.defaults.run) ? job.defaults.run : {};
    let workdir: string | undefined;
    const rawWd = literal(jobDefaults['working-directory'] ?? wfDefaults['working-directory']);
    if (rawWd !== null) {
      const wd = normWorkdir(substMatrix(rawWd, combo));
      if (wd.ok) workdir = wd.path;
      else
        jobItem(
          'needs_decision',
          'expression',
          `the default working directory ${rawWd} cannot be used: set the folder by hand`,
        );
    }
    const defaultShell = literal(jobDefaults.shell ?? wfDefaults.shell);

    // Services.
    const services: CiJob['services'] = [];
    const svcIds: string[] = [];
    const svcs = isObj(job.services) ? job.services : {};
    let pgGuessed: string | null = null;
    for (const [sid, s] of Object.entries(svcs)) {
      const image = typeof s === 'string' ? s : isObj(s) && typeof s.image === 'string' ? s.image : '';
      const m = hasExpr(image) ? null : image.match(POSTGRES_IMAGE);
      if (m && !services.length) {
        const so: Obj = isObj(s) ? s : {};
        const senv = isObj(so.env) ? so.env : {};
        const v = postgresVersion(m[1]);
        const dbRaw = literal(senv.POSTGRES_DB) ?? literal(senv.POSTGRES_USER) ?? 'postgres';
        services.push({
          kind: 'postgres',
          version: v.version,
          database: DB_NAME.test(dbRaw) ? dbRaw : 'test',
          urlEnv: 'DATABASE_URL',
        });
        svcIds.push(sid);
        if (v.guessed) pgGuessed = `${image} is proposed as test Postgres ${v.version}: check the version`;
        const settings = [
          senv.POSTGRES_USER !== undefined ? 'user' : null,
          senv.POSTGRES_PASSWORD !== undefined ? 'password' : null,
          so.ports !== undefined ? 'ports' : null,
          so.options !== undefined ? 'health options' : null,
        ].filter(Boolean);
        if (settings.length)
          jobItem(
            'skipped',
            'service_setting',
            `service ${sid}: ${settings.join(', ')} are not used: the test Postgres has its own user, password and port`,
          );
      } else {
        jobItem(
          'needs_decision',
          'service',
          m
            ? `service ${sid} is a second Postgres: only one test Postgres per job is supported`
            : `service ${sid} (${image || 'no image'}) is not supported: only a test Postgres is`,
        );
      }
    }
    if (pgGuessed) jobItem('needs_decision', 'service', pgGuessed);

    // Job env: workflow env, then the job's own (the job wins). Literal values only.
    const env: Record<string, string> = {};
    const reservedEnv: string[] = [];
    const jobEnvRaw = { ...wfEnv, ...(isObj(job.env) ? job.env : {}) };
    for (const [k, v] of Object.entries(jobEnvRaw)) {
      const lit = literal(v);
      const value = lit === null ? null : substMatrix(lit, combo);
      if (value === null)
        jobItem('needs_decision', 'expression', `variable ${k} is not a plain value: it is left out`);
      else if (hasExpr(value)) {
        const r = references(value)[0] ?? { kind: 'expression' as const, ref: '' };
        jobItem('needs_decision', r.kind, `variable ${k} ${refDetail(r)}: it is left out`);
      } else if (findSecret(value))
        jobItem('needs_decision', 'secret_value', `variable ${k} looks like a secret: it is left out`);
      else if (!CI_ENV_NAME.test(k) || value.length > ENV_VALUE_MAX)
        jobItem('needs_decision', 'expression', `variable ${k} cannot be set in CI checks: it is left out`);
      else {
        // a name the runner manages stays here only until the test Postgres had its chance to take it as its URL
        env[k] = value;
        if (isCiReservedEnv(k)) reservedEnv.push(k);
      }
    }
    const pg = services[0];
    if (pg) {
      const hosts = [
        'localhost',
        '127\\.0\\.0\\.1',
        ...svcIds.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      ];
      const urlRe = new RegExp(`^postgres(?:ql)?://[^@\\s]*@(?:${hosts.join('|')})(?:[:/?]|$)`);
      const urlVars = Object.keys(env).filter((k) => urlRe.test(env[k] ?? ''));
      const urlVar = urlVars.find((k) => SECRET_NAME.test(k) && !isCiReservedUrlEnv(k));
      // A URL variable the test Postgres cannot fill (its name is not UPPER_SNAKE_CASE, or a second one): it points at
      // GitHub's service, so it is left out and listed.
      for (const k of urlVars.filter((k) => k !== urlVar)) {
        delete env[k];
        jobItem(
          'needs_decision',
          'service',
          `variable ${k} holds a Postgres URL the test Postgres cannot give (its URL goes to one UPPER_SNAKE_CASE variable): it is left out`,
        );
      }
      if (urlVar) {
        pg.urlEnv = urlVar;
        delete env[urlVar];
        jobItem('skipped', 'service_setting', `${urlVar} is given by the test Postgres`);
      } else {
        if (env.DATABASE_URL !== undefined) delete env.DATABASE_URL;
        jobItem(
          'needs_decision',
          'service',
          'the test Postgres URL is given in DATABASE_URL: check the variable your tests read',
        );
      }
    }
    for (const k of reservedEnv.filter((k) => k in env)) {
      delete env[k];
      jobItem(
        'needs_decision',
        'reserved_env',
        `variable ${k} is managed by the Guildwise app and cannot be set in CI checks: it is left out`,
      );
    }
    const envKeys = Object.keys(env);
    for (const k of envKeys.slice(CI_MAX_ENV)) {
      delete env[k];
      jobItem(
        'needs_decision',
        'expression',
        `variable ${k} is left out: a job holds at most ${CI_MAX_ENV} variables`,
      );
    }

    // Job notes.
    const tmin = job['timeout-minutes'];
    let timeoutMin: number | undefined;
    if (typeof tmin === 'number') {
      timeoutMin = Math.min(360, Math.max(1, Math.round(tmin)));
      if (timeoutMin !== tmin)
        jobItem('needs_decision', 'timeout', `timeout ${tmin} min is proposed as ${timeoutMin} min`);
    } else if (tmin !== undefined)
      jobItem('needs_decision', 'timeout', 'the timeout is an expression: the default is proposed');
    if (job.if !== undefined)
      jobItem(
        'needs_decision',
        'if',
        `runs in GitHub only when ${String(job.if).slice(0, 120)}; Guildwise always runs it`,
      );
    const needs = needsOf(id);
    if (needs.length)
      jobItem('needs_decision', 'needs', `runs after ${needs.join(', ')} in GitHub; proposed after it`);
    if (job['continue-on-error'] !== undefined)
      jobItem(
        'needs_decision',
        'continue_on_error',
        'may fail in GitHub without failing the run; in Guildwise a failing job fails',
      );
    if (job.container !== undefined)
      jobItem(
        'needs_decision',
        'container',
        'runs in a container in GitHub; Guildwise runs it in its own sandbox',
      );
    const runsOn = JSON.stringify(job['runs-on'] ?? '');
    if (/windows|macos|\$\{\{/i.test(runsOn))
      jobItem(
        'needs_decision',
        'runs_on',
        `runs on ${runsOn.slice(0, 80)} in GitHub; Guildwise runs checks in a Linux private space`,
      );

    // Steps.
    const steps: CiStep[] = [];
    const stepRefs: CiImportJobDraft['stepRefs'] = [];
    for (const [i, rs] of rawSteps.entries()) {
      const s: Obj = isObj(rs) ? rs : {};
      const label =
        typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 120) : `step ${i + 1}`;
      const blocks: Array<{ decision: CiImportItem['decision']; kind: CiImportKind; detail: string }> = [];
      const notes: Array<{ decision: CiImportItem['decision']; kind: CiImportKind; detail: string }> = [];
      const emit = () => {
        for (const [n, b] of blocks.entries())
          item({ ...b, job: id, step: label, stepIndex: i, countsStep: n === 0 });
      };
      const hasUses = typeof s.uses === 'string';
      const hasRun = typeof s.run === 'string';
      if (hasUses === hasRun) {
        blocks.push({
          decision: 'skipped',
          kind: 'invalid_step',
          detail: 'the step has neither or both of uses: and run:',
        });
        emit();
        continue;
      }
      if (hasUses) {
        const uses = s.uses as string;
        const reason = skippableAction(uses);
        const refs = references(JSON.stringify(s.with ?? {})).filter((r) => r.kind !== 'expression');
        const reads = refs.length ? ` (it reads ${[...new Set(refs.map((r) => r.ref))].join(', ')})` : '';
        blocks.push(
          reason
            ? { decision: 'skipped', kind: 'uses', detail: `${uses.split('@')[0]}: ${reason}${reads}` }
            : {
                decision: 'needs_decision',
                kind: 'uses',
                detail: `the action ${uses.split('@')[0]} cannot run in Guildwise: replace it with commands${reads}`,
              },
        );
        emit();
        continue;
      }

      // A run step.
      const stepEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(isObj(s.env) ? s.env : {})) {
        const lit = literal(v);
        const value = lit === null ? null : substMatrix(lit, combo);
        if (value === null)
          blocks.push({
            decision: 'needs_decision',
            kind: 'expression',
            detail: `variable ${k} is not a plain value`,
          });
        else if (hasExpr(value))
          for (const r of references(value))
            blocks.push({
              decision: 'needs_decision',
              kind: r.kind,
              detail: `variable ${k} ${refDetail(r)}`,
            });
        else if (findSecret(value))
          blocks.push({
            decision: 'needs_decision',
            kind: 'secret_value',
            detail: `variable ${k} looks like a secret`,
          });
        else if (isCiReservedEnv(k))
          blocks.push({
            decision: 'needs_decision',
            kind: 'reserved_env',
            detail: `variable ${k} is managed by the Guildwise app and cannot be set in CI checks`,
          });
        else if (!CI_ENV_NAME.test(k) || value.length > ENV_VALUE_MAX || pg?.urlEnv === k)
          blocks.push({
            decision: 'needs_decision',
            kind: 'expression',
            detail: `variable ${k} cannot be set in CI checks`,
          });
        else stepEnv[k] = value;
      }
      if (Object.keys(stepEnv).length > CI_MAX_ENV)
        blocks.push({
          decision: 'needs_decision',
          kind: 'expression',
          detail: `more than ${CI_MAX_ENV} variables`,
        });

      let run = substMatrix(s.run as string, combo);
      run = run.replace(EXPR, (all, inner: string) => {
        const m = inner.trim().match(/^env\.([A-Za-z_][A-Za-z0-9_]*)$/);
        const n = m?.[1];
        if (n && (n in stepEnv || n in env || pg?.urlEnv === n)) return `\${${n}}`;
        return all;
      });
      if (!run.trim())
        blocks.push({ decision: 'skipped', kind: 'invalid_step', detail: 'the command is empty' });
      for (const r of references(run))
        blocks.push({ decision: 'needs_decision', kind: r.kind, detail: refDetail(r) });
      const file = run.match(GITHUB_FILES);
      if (file)
        blocks.push({
          decision: 'needs_decision',
          kind: 'github_file',
          detail: `writes to $GITHUB_${file[1]}, which only GitHub Actions provides`,
        });
      if (SUDO.test(run))
        blocks.push({
          decision: 'needs_decision',
          kind: 'sudo',
          detail:
            "uses sudo: the private space has no root: provide the tool through the computer's toolchains",
        });
      if (findSecret(run))
        blocks.push({
          decision: 'needs_decision',
          kind: 'secret_value',
          detail: 'the command looks like it holds a secret',
        });
      if (run.length > RUN_MAX)
        blocks.push({
          decision: 'needs_decision',
          kind: 'too_long',
          detail: `the command is longer than ${RUN_MAX} characters`,
        });
      const shell = literal(s.shell) ?? defaultShell;
      if (shell !== null && !/^(bash|sh)(\s|$)/.test(shell.trim()))
        blocks.push({
          decision: 'needs_decision',
          kind: 'shell',
          detail: `runs in ${shell}: Guildwise runs commands in bash`,
        });

      let stepWd: string | undefined;
      const rawStepWd = literal(s['working-directory']);
      if (rawStepWd !== null) {
        const wd = normWorkdir(substMatrix(rawStepWd, combo));
        if (!wd.ok)
          blocks.push({
            decision: 'needs_decision',
            kind: 'expression',
            detail: `the working directory ${rawStepWd} cannot be used`,
          });
        else if (wd.path !== workdir) stepWd = wd.path;
      }

      if (blocks.length) {
        emit();
        continue;
      }

      const others = [...new Set([...run.matchAll(GITHUB_VARS)].map((m) => m[1]))];
      if (others.length)
        notes.push({
          decision: 'needs_decision',
          kind: 'github_env',
          detail: `reads ${others.map((o) => `$${o}`).join(', ')}, which only GitHub Actions sets`,
        });
      if (s.if !== undefined)
        notes.push({
          decision: 'needs_decision',
          kind: 'if',
          detail: `runs in GitHub only when ${String(s.if).slice(0, 120)}; Guildwise always runs it`,
        });
      if (s['continue-on-error'] !== undefined)
        notes.push({
          decision: 'needs_decision',
          kind: 'continue_on_error',
          detail: 'a failing step fails the job in Guildwise',
        });
      if (s['timeout-minutes'] !== undefined)
        notes.push({
          decision: 'skipped',
          kind: 'timeout',
          detail: 'a step has no timeout of its own in Guildwise: the job timeout applies',
        });
      for (const n of notes) item({ ...n, job: id, step: label, stepIndex: i, countsStep: false });

      const rawStepName = typeof s.name === 'string' ? substMatrix(s.name, combo).trim() : '';
      const stepName = (
        rawStepName && !hasExpr(rawStepName)
          ? rawStepName
          : `Run ${
              run
                .split('\n')
                .find((l) => l.trim())
                ?.trim() ?? ''
            }`
      ).slice(0, STEP_NAME_MAX);
      steps.push({
        name: stepName.trim() || `Step ${i + 1}`,
        ...(stepWd ? { workdir: stepWd } : {}),
        ...(Object.keys(stepEnv).length ? { env: stepEnv } : {}),
        run,
      });
      stepRefs.push({ step: label, stepIndex: i });
    }

    if (!steps.length) {
      jobItem('skipped', 'no_run_steps', `${name}: no step could be imported, so the job is not proposed`);
      continue;
    }
    out.jobs.push({
      file: f.path,
      id,
      job: {
        name,
        ...(workdir ? { workdir } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(timeoutMin !== undefined ? { timeoutMin } : {}),
        services,
        secrets: [],
        steps,
      },
      stepRefs,
    });
  }
}

export const githubActionsImporter: CiImporter = {
  source: 'github-actions',
  label: 'GitHub Actions',
  sourceSpec: { dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }], files: [] },
  parse(files) {
    const out: CiImportDraft = { jobs: [], items: [], files: [] };
    for (const f of files) parseFile(f, out);
    return out;
  },
};
