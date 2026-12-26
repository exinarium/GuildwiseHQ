import { type OsKind, WSL_DISTRO } from './elevate.ts';

export type RunnerState = 'not-installed' | 'running' | 'connecting' | 'stopped' | 'failed';

export interface ServiceState {
  state: RunnerState;
  /** Exit 78: the runner refused to start because a start-up check failed. */
  startupRefused?: boolean;
}

/** The exit code the runner uses when its start-up check refuses (RestartPreventExitStatus). */
export const STARTUP_REFUSED_EXIT = 78;

function keyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** `systemctl show <unit> -p LoadState,ActiveState,SubState,Result,ExecMainStatus`. */
export function parseSystemctlShow(text: string, apiAnswers: boolean): ServiceState {
  const kv = keyValues(text);
  if (kv.LoadState === 'not-found' || !kv.LoadState) return { state: 'not-installed' };
  const status = Number(kv.ExecMainStatus ?? '0');
  if (status === STARTUP_REFUSED_EXIT && kv.ActiveState !== 'active')
    return { state: 'failed', startupRefused: true };
  if (kv.ActiveState === 'failed') return { state: 'failed' };
  if (kv.ActiveState === 'activating' && kv.SubState === 'auto-restart' && status !== 0)
    return { state: 'failed' };
  if (kv.ActiveState === 'active' || kv.ActiveState === 'activating' || kv.ActiveState === 'reloading')
    return { state: apiAnswers ? 'running' : 'connecting' };
  return kv.Result && kv.Result !== 'success' ? { state: 'failed' } : { state: 'stopped' };
}

/** `launchctl print system/<label>`; a missing service prints an error and exits non-zero. */
export function parseLaunchctlPrint(text: string, exitCode: number, apiAnswers: boolean): ServiceState {
  if (exitCode !== 0 || !/state\s*=/.test(text)) return { state: 'not-installed' };
  const state = /\bstate\s*=\s*([a-z ]+)/.exec(text)?.[1]?.trim();
  const lastExit = Number(/last exit code\s*=\s*(-?\d+)/.exec(text)?.[1] ?? '0');
  if (state === 'running') return { state: apiAnswers ? 'running' : 'connecting' };
  if (lastExit === STARTUP_REFUSED_EXIT) return { state: 'failed', startupRefused: true };
  return lastExit !== 0 ? { state: 'failed' } : { state: 'stopped' };
}

/** After this long active without an API answer the runner counts as failed. */
export const CONNECTING_LIMIT_MS = 30_000;

export function settleConnecting(s: ServiceState, activeForMs: number): ServiceState {
  return s.state === 'connecting' && activeForMs > CONNECTING_LIMIT_MS ? { state: 'failed' } : s;
}

/** How the app reads the service state (no rights needed). */
export function readCommand(
  os: OsKind,
  o: { unit: string; label: string; distro?: string },
): { file: string; args: string[] } {
  const show = ['show', o.unit, '-p', 'LoadState,ActiveState,SubState,Result,ExecMainStatus'];
  if (os === 'linux') return { file: 'systemctl', args: show };
  if (os === 'darwin') return { file: '/bin/launchctl', args: ['print', `system/${o.label}`] };
  // no such distribution: wsl.exe prints an error and no LoadState, which reads as not installed
  return { file: 'wsl.exe', args: ['-d', o.distro ?? WSL_DISTRO, '-u', 'root', '--', 'systemctl', ...show] };
}
