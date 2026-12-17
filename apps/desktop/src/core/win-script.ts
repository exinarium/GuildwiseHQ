import { parseWinAppLine, type WinAppEvent, type WinFacts } from '@aom/shared';
import type { Command } from './elevate.ts';

/**
 * The hidden, unelevated windows.ps1 app phases: preflight (read-only facts), continue (the agents' private space) and
 * office (office work only). The window never shows, the script never asks a question (-NonInteractive), and the app
 * reads only its `GWAPP {json}` lines. The link token goes on stdin to the office phase only; never in argv or env.
 */
export type WinScriptPhase = 'preflight' | 'continue' | 'office';

/** Preflight is reads only: it ends in a minute or it is stopped. */
export const PREFLIGHT_TIMEOUT_MS = 60_000;
/** Continue downloads and builds the private space. */
export const CONTINUE_TIMEOUT_MS = 60 * 60_000;

export function phaseCommand(
  script: string,
  phase: WinScriptPhase,
  officeReason?: 'no_admin' | 'virtualization_off' | 'linux_feature_failed',
): Command {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    script,
    `--app-phase=${phase}`,
  ];
  if (phase === 'office' && officeReason) args.push(`--office-reason=${officeReason}`);
  return { file: 'powershell.exe', args };
}

/** Only the office phase gets stdin (the link token, one line); the others get none. */
export function phaseStdin(phase: WinScriptPhase, linkToken: string | null): string | null {
  return phase === 'office' && linkToken ? `${linkToken}\n` : null;
}

/** The app events in a phase's output; every other line is ignored. */
export function phaseEvents(stdout: string): WinAppEvent[] {
  const out: WinAppEvent[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const e = parseWinAppLine(line);
    if (e) out.push(e);
  }
  return out;
}

/** The preflight's facts, or null when the phase printed none (it failed or was stopped). */
export function preflightFacts(stdout: string): WinFacts | null {
  for (const e of phaseEvents(stdout)) if (e.type === 'facts') return e;
  return null;
}

/** How continue (or office) ended: done, or failed with the script's own sentence. */
export function phaseResult(
  stdout: string,
  exitCode: number | null,
  fallback: string,
): { ok: true } | { ok: false; detail: string } {
  const events = phaseEvents(stdout);
  const failed = events.find((e) => e.type === 'failed');
  if (failed && failed.type === 'failed') return { ok: false, detail: failed.detail || fallback };
  if (exitCode === 0 && events.some((e) => e.type === 'done')) return { ok: true };
  if (exitCode === 0) return { ok: true };
  return { ok: false, detail: fallback };
}
