import {
  type FixPlatform,
  type FixRunAs,
  fixCommandOf,
  PREFLIGHT_REPORT_VERSION,
  type PreflightReport,
  PreflightReportSchema,
  type RunnerCommandFor,
  resolveFix,
  v1Report,
} from '@aom/shared';
import { cliHint } from '../policy/local-command.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { AI_SIGN_IN_TITLE, type AiSignInInput, aiSignInCheck } from './checks/ai-sign-in.ts';
import { FREE_DISK_TITLE, freeDiskCheck } from './checks/disk.ts';
import { GIT_HOST_TITLE, type GitHostInput, gitHostCheck } from './checks/git-host.ts';
import { PASSKEY_TITLE, type PasskeyInput, passkeyCheck } from './checks/passkey.ts';
import {
  VIRTUALIZATION_TITLE,
  type VirtualizationInput,
  virtualizationCheck,
} from './checks/virtualization.ts';
import { uniqueIds } from './ids.ts';
import { evaluateLegacy, type LegacyProbes } from './legacy.ts';
import { type Evaluated, prefixOf, single } from './types.ts';

export const DISK_TIMEOUT_MS = 5_000;
export const GIT_HOST_TIMEOUT_MS = 30_000;
export const AI_SIGN_IN_TIMEOUT_MS = 20_000;
export const PASSKEY_TIMEOUT_MS = 5_000;
export const VIRTUALIZATION_TIMEOUT_MS = 20_000;

/** The probes of the new checks; the git host check also gets the clones the legacy part scanned. */
export interface NewCheckProbes {
  freeBytes(): number;
  gitConnections(): Promise<GitHostInput['connections']>;
  liveSsh: GitHostInput['liveSsh'];
  /** github.com through the runner's own gh (signed in from the web page); absent or null: the old way. */
  github?: GitHostInput['github'];
  ai: AiSignInInput;
  passkey: PasskeyInput;
  virtualization: VirtualizationInput;
  /** Scales every timeout (tests). */
  timeoutScale?: number;
}

export type DoctorProbes = LegacyProbes & NewCheckProbes;

/** A check that does not answer in time is `waiting` (prints warn, never FAIL: a slow network must not fail an install). */
export async function withTimeout<T>(run: () => Promise<T> | T, ms: number, onTimeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.resolve().then(run), late]);
  } finally {
    clearTimeout(timer);
  }
}

const timedOut = (id: string, title: string, lineName: string, ms: number) => () =>
  single(
    id,
    title,
    lineName,
    'waiting',
    `${title} did not answer within ${Math.round(ms / 1000)} seconds; check again.`,
  );

/** A check the runner runs again alone, after a sign-in or access change. */
export type RecheckPart = 'ai-sign-in' | 'git-host';
/** The one record each part gives. */
export const PART_RECORD_ID = {
  'ai-sign-in': 'ai-runtime-sign-in',
  'git-host': 'git-host-sign-in',
} as const satisfies Record<RecheckPart, string>;

const scaled = (p: NewCheckProbes) => (ms: number) => Math.max(1, Math.round(ms * (p.timeoutScale ?? 1)));

/** The code host check (one record, `git-host-sign-in`) for the clones' remotes. */
export function gitHostPart(p: NewCheckProbes, remotes: string[]): Promise<Evaluated> {
  const t = scaled(p);
  return withTimeout(
    async () =>
      gitHostCheck({
        connections: await p.gitConnections(),
        remotes,
        liveSsh: p.liveSsh,
        ...(p.github ? { github: p.github } : {}),
      }),
    t(GIT_HOST_TIMEOUT_MS),
    timedOut(PART_RECORD_ID['git-host'], GIT_HOST_TITLE, 'code hosting', t(GIT_HOST_TIMEOUT_MS)),
  );
}

/** The AI sign-in check (one record, `ai-runtime-sign-in`). */
export function aiSignInPart(p: NewCheckProbes): Promise<Evaluated> {
  const t = scaled(p);
  return withTimeout(
    () => aiSignInCheck(p.ai),
    t(AI_SIGN_IN_TIMEOUT_MS),
    timedOut(PART_RECORD_ID['ai-sign-in'], AI_SIGN_IN_TITLE, 'AI account', t(AI_SIGN_IN_TIMEOUT_MS)),
  );
}

/**
 * One check alone (after a sign-in or access change): the same probes and timeouts as the full run. The code host
 * check scans the same clones as the full run, for their remotes.
 */
export async function evaluateDoctorPart(p: DoctorProbes, part: RecheckPart): Promise<Evaluated> {
  if (part === 'ai-sign-in') return aiSignInPart(p);
  let roots: string[] = [];
  try {
    roots = p.loadConfig(p.paths.config).repoRoots;
  } catch {
    // No settings: the full run reports that; this check then sees no clones.
  }
  const scanned = roots.length ? await p.scanAllRepos(roots) : [];
  return gitHostPart(
    p,
    scanned.map((r) => r.remoteUrl).filter((u): u is string => !!u),
  );
}

/** Every check, in the printed order: the existing lines first, then the new checks. */
export async function evaluateDoctor(p: DoctorProbes): Promise<Evaluated[]> {
  const legacy = await evaluateLegacy(p);
  const t = scaled(p);
  const remotes = legacy.scanned.map((r) => r.remoteUrl).filter((u): u is string => !!u);
  const fresh = await Promise.all([
    withTimeout(
      () => freeDiskCheck(p.freeBytes),
      t(DISK_TIMEOUT_MS),
      timedOut('free-disk', FREE_DISK_TITLE, 'disk space', t(DISK_TIMEOUT_MS)),
    ),
    gitHostPart(p, remotes),
    aiSignInPart(p),
    withTimeout(
      () => passkeyCheck(p.passkey),
      t(PASSKEY_TIMEOUT_MS),
      timedOut('approval-passkey', PASSKEY_TITLE, 'approval passkey', t(PASSKEY_TIMEOUT_MS)),
    ),
    withTimeout<Evaluated | null>(
      () => virtualizationCheck(p.virtualization),
      t(VIRTUALIZATION_TIMEOUT_MS),
      timedOut('virtualization', VIRTUALIZATION_TITLE, 'virtualization', t(VIRTUALIZATION_TIMEOUT_MS)),
    ),
  ]);
  return uniqueIds([...legacy.evals, ...fresh.filter((e): e is Evaluated => e !== null)]);
}

/**
 * The text lines, as doctor always printed them. Under a "Needs you" record, one more line with the command or what to
 * do on this platform (every needs_you record carries a fix), with this runner's own command (`cmd`).
 */
export function renderText(
  evals: Evaluated[],
  platform?: FixPlatform,
  cmd: RunnerCommandFor = cliHint,
): string[] {
  return evals.flatMap((e) => {
    const out = e.lines.map((l) => `${prefixOf(l.ok)}  ${l.name}: ${redactSecrets(l.detail)}`);
    const how =
      platform && e.record.state === 'needs_you' && e.record.fixId
        ? fixCommandOf(e.record.fixId, platform, cmd)
        : undefined;
    if (how) out.push(`      to fix: ${how}`);
    return out;
  });
}

/**
 * Which states a reader knows: 2 all of them, 1 only the v1 states (an older installer script, server or desktop app:
 * `optional` goes out as ok, `warning` as needs_you).
 */
export type StatesVersion = 1 | 2;

/** `--states <n>`: anything but 2 is 1. */
export const statesOf = (v: string | number | undefined): StatesVersion => (String(v) === '2' ? 2 : 1);

/** The report of `doctor --json` and of `preflight.report`: every record, details redacted. */
export function buildReport(evals: Evaluated[], states: StatesVersion = 2): PreflightReport {
  const report = PreflightReportSchema.parse({
    version: PREFLIGHT_REPORT_VERSION,
    checks: evals.map((e) => ({ ...e.record, detail: redactSecrets(e.record.detail) })),
  });
  return states === 2 ? report : v1Report(report);
}

/** The one JSON document of `doctor --json`. */
export function renderJson(evals: Evaluated[], states: StatesVersion = 2): string {
  return `${JSON.stringify(buildReport(evals, states), null, 2)}\n`;
}

/** Tabs and line breaks would split a `doctor --lines` record: fold them into one space. */
const oneField = (s: string): string => s.replace(/[\t\r\n]+/g, ' ').trim();

/**
 * Who runs a record's fix on this platform, from the shared fix registry: `runner` or `admin` when that account can run it
 * here, `manual` when only the person can (also a fix that does not apply to this platform), `-` for no fix.
 */
export function fixRunnerOf(fixId: string | undefined, platform: FixPlatform): FixRunAs | '-' {
  if (!fixId) return '-';
  const fix = resolveFix(fixId, platform);
  if (!fix?.available) return 'manual';
  return fix.runAs;
}

/**
 * `doctor --lines`: one tab-separated record per check, in report order, for the terminal installer (bash reads it with
 * `IFS=$'\t' read -r state id fix runas title detail`; no JSON in shell). An empty fix is `-`; `runas` is who runs the
 * fix here (`fixRunnerOf`). `only` keeps the records of one check id (`repo-broken` keeps `repo-broken:web`), to re-run a
 * check after its fix.
 */
export function renderLines(report: PreflightReport, platform: FixPlatform, only?: string): string {
  const keep = (id: string) => !only || id === only || id.startsWith(`${only}:`);
  return report.checks
    .filter((c) => keep(c.id))
    .map((c) =>
      [
        c.state,
        c.id,
        c.fixId ?? '-',
        fixRunnerOf(c.fixId, platform),
        oneField(c.title),
        oneField(c.detail),
      ].join('\t'),
    )
    .map((l) => `${l}\n`)
    .join('');
}

/** 1 when any check failed (as before: only a FAIL line sets it). */
export const exitCodeOf = (evals: Evaluated[]): 0 | 1 =>
  evals.some((e) => e.record.state === 'failed') ? 1 : 0;
