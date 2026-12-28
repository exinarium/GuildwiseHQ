import {
  type FixPlatform,
  type FixRunAs,
  fixCommandOf,
  PREFLIGHT_REPORT_VERSION,
  type PreflightReport,
  PreflightReportSchema,
  resolveFix,
  v1Report,
} from '@aom/shared';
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

/** Every check, in the printed order: the existing lines first, then the new checks. */
export async function evaluateDoctor(p: DoctorProbes): Promise<Evaluated[]> {
  const legacy = await evaluateLegacy(p);
  const scale = p.timeoutScale ?? 1;
  const t = (ms: number) => Math.max(1, Math.round(ms * scale));
  const remotes = legacy.scanned.map((r) => r.remoteUrl).filter((u): u is string => !!u);
  const fresh = await Promise.all([
    withTimeout(
      () => freeDiskCheck(p.freeBytes),
      t(DISK_TIMEOUT_MS),
      timedOut('free-disk', FREE_DISK_TITLE, 'disk space', t(DISK_TIMEOUT_MS)),
    ),
    withTimeout(
      async () =>
        gitHostCheck({
          connections: await p.gitConnections(),
          remotes,
          liveSsh: p.liveSsh,
          ...(p.github ? { github: p.github } : {}),
        }),
      t(GIT_HOST_TIMEOUT_MS),
      timedOut('git-host-sign-in', GIT_HOST_TITLE, 'code hosting', t(GIT_HOST_TIMEOUT_MS)),
    ),
    withTimeout(
      () => aiSignInCheck(p.ai),
      t(AI_SIGN_IN_TIMEOUT_MS),
      timedOut('ai-runtime-sign-in', AI_SIGN_IN_TITLE, 'AI account', t(AI_SIGN_IN_TIMEOUT_MS)),
    ),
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
 * do on this platform (every needs_you record carries a fix).
 */
export function renderText(evals: Evaluated[], platform?: FixPlatform): string[] {
  return evals.flatMap((e) => {
    const out = e.lines.map((l) => `${prefixOf(l.ok)}  ${l.name}: ${redactSecrets(l.detail)}`);
    const how =
      platform && e.record.state === 'needs_you' && e.record.fixId
        ? fixCommandOf(e.record.fixId, platform)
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
