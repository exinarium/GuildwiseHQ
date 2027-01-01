import type { PreflightStepId } from '@aom/shared';
import type { Command, OsKind } from './elevate.ts';
import { type SetupView, STATE_LABELS } from './setup-steps.ts';

/** The installer files the server serves for the app (`GET /install/app/:file`). */
export function installerFile(os: OsKind): 'linux.sh' | 'macos.sh' | 'windows.ps1' {
  return os === 'darwin' ? 'macos.sh' : os === 'win32' ? 'windows.ps1' : 'linux.sh';
}

export function installerUrl(server: string, os: OsKind): string {
  return `${server.replace(/\/+$/, '')}/install/app/${installerFile(os)}`;
}

/** A progress file name: 24 of a-z0-9 (what guildwise-admin and the installer accept). */
export function progressName(random: (n: number) => Uint8Array): string {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(random(24), (b) => abc[b % abc.length]).join('');
}

export const PROGRESS_DIR = '/var/run/guildwise-app';

/**
 * The one elevated process of an install. Linux and macOS: the fetched installer in app mode as root, for the person who
 * pressed the button. Windows: the fetched windows.ps1 (it elevates itself once and resumes after a restart).
 */
export function installCommand(
  os: OsKind,
  o: {
    script: string;
    forUser: string;
    progress: string;
    pairingCode?: string;
    server?: string;
    /** The saved certificate authority of this server (Linux and macOS: windows.ps1 has no such option). */
    caFile?: string;
  },
): Command {
  if (os === 'win32')
    return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', o.script] };
  return {
    file: '/bin/bash',
    args: [
      o.script,
      '--app',
      '--for-user',
      o.forUser,
      '--progress-file',
      o.progress,
      ...(o.server ? ['--server', o.server] : []),
      ...(o.caFile ? ['--ca-file', o.caFile] : []),
      ...(o.pairingCode ? ['--pairing-code', o.pairingCode] : []),
    ],
  };
}

export interface ProgressRecord {
  step: string;
  status: string;
  detail: string;
}

/** Parses the JSON lines; partial or foreign lines are skipped. */
export function parseProgress(text: string): ProgressRecord[] {
  const out: ProgressRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<ProgressRecord>;
      if (typeof r.step === 'string' && typeof r.status === 'string')
        out.push({ step: r.step, status: r.status, detail: typeof r.detail === 'string' ? r.detail : '' });
    } catch {
      // a line still being written
    }
  }
  return out;
}

/** Installer step names (the `report` steps of the bash installer) → the drawn step they move. */
const STEP_OF: Record<string, PreflightStepId> = {
  system: 'computer',
  tools: 'computer',
  download: 'computer',
  user: 'separation',
  admin: 'separation',
  service: 'separation',
  sandbox: 'private-space',
  docker: 'private-space',
  policy: 'safety',
  pair: 'connected',
  'app-link': 'connected',
};

export type InstallLine = 'waiting' | 'running' | 'ok' | 'failed';

/** The six lines during an install: each moves as the installer reports its steps. */
export function installLines(records: readonly ProgressRecord[]): Record<PreflightStepId, InstallLine> {
  const lines: Record<PreflightStepId, InstallLine> = {
    computer: 'waiting',
    separation: 'waiting',
    'private-space': 'waiting',
    safety: 'waiting',
    passkey: 'waiting',
    connected: 'waiting',
  };
  for (const r of records) {
    const step = STEP_OF[r.step];
    if (!step || lines[step] === 'failed') continue;
    lines[step] = r.status === 'failed' ? 'failed' : r.status === 'ok' ? 'ok' : 'running';
  }
  return lines;
}

/** The progress file of an install, in the root-owned folder the installer writes it to. */
export function progressPath(name: string): string {
  return `${PROGRESS_DIR}/${name}.jsonl`;
}

/**
 * The six lines while the installer runs: each step takes its install state, and a failed step shows the installer's
 * own detail, the others their drawn sentence. Steps the installer does not report on (yet) stay waiting.
 */
export function installView(view: SetupView, records: readonly ProgressRecord[]): SetupView {
  const lines = installLines(records);
  const failedDetail: Partial<Record<PreflightStepId, string>> = {};
  for (const r of records) {
    const step = STEP_OF[r.step];
    if (step && r.status === 'failed' && !(step in failedDetail)) failedDetail[step] = r.detail;
  }
  return {
    ...view,
    steps: view.steps.map((s) => {
      const state = lines[s.step];
      return {
        ...s,
        state,
        stateLabel: STATE_LABELS[state],
        detail: state === 'failed' ? (failedDetail[s.step] ?? '') : (s.sentence ?? ''),
        open: false,
        checks: [],
      };
    }),
    more: [],
    moreOpen: false,
    fixAll: false,
    connected: false,
  };
}

/**
 * The Linux login item (`~/.config/autostart/guildwise.desktop`): the app opens hidden in the tray. `Exec` is quoted
 * as the Desktop Entry spec asks, so a path with spaces or quotes stays one argument.
 */
export function autostartEntry(exe: string): string {
  const quoted = `"${exe.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Guildwise',
    `Exec=${quoted} --hidden`,
    'X-GNOME-Autostart-enabled=true',
    'NoDisplay=true',
    '',
  ].join('\n');
}
