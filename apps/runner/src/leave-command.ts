import { hostname, platform } from 'node:os';
import type { SignedReleaseProof } from '@aom/shared';
import { loadConfig } from './config.ts';
import { toLeaveUrl } from './connection/client.ts';
import { LEAVE_TIMEOUT_MS, type LeaveResult, leaveServer } from './connection/leave.ts';
import { type InstanceCa, loadInstanceCa } from './health/instance-ca.ts';
import { entryConfigPath, findPairing, loadIndex } from './pairings.ts';
import { resolveDataDir } from './paths.ts';
import { cliHint } from './policy/local-command.ts';
import { currentReleaseProof } from './update/proof.ts';
import { RUNNER_VERSION } from './version.ts';

/** The longest `--timeout` the leave command accepts (seconds). */
export const MAX_LEAVE_TIMEOUT_SEC = 60;

export interface LeaveCommandDeps {
  leave: typeof leaveServer;
  proof: (version: string) => SignedReleaseProof | null;
  print: (line: string) => void;
  /** The CA copy the service trusts (`--ca-file` at setup); absent: none is used. */
  instanceCa?: () => InstanceCa;
}
const defaultDeps: LeaveCommandDeps = {
  leave: leaveServer,
  proof: (v) => currentReleaseProof(v),
  print: (l) => console.log(l),
  instanceCa: () => loadInstanceCa(),
};

/** The hello of a leave socket: the minimal hello of a runner that runs nothing, with purpose 'leave' and the proof. */
export function leaveHello(release: SignedReleaseProof): Record<string, unknown> {
  return {
    runnerVersion: RUNNER_VERSION,
    protocol: 1,
    platform: platform(),
    hostname: hostname(),
    runtimes: [],
    repos: [],
    vaults: [],
    activeShifts: [],
    outboxPending: 0,
    purpose: 'leave',
    release,
  };
}

function timeoutOf(v: string | undefined): number {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n) || n <= 0) return LEAVE_TIMEOUT_MS;
  return Math.min(n, MAX_LEAVE_TIMEOUT_SEC) * 1000;
}

/**
 * `guildwise-runner leave <pairing>`: tells that pairing's server that this computer leaves, so Guildwise unlinks it
 * (claims released, shifts stopped, token refused). It does not forget the pairing here (`unpair` does). Returns the
 * exit code: 0 when the server unlinked it (or had already), 1 otherwise. `--json` prints exactly one line.
 */
export async function leaveCommand(
  selector: string,
  opts: { dataDir?: string; json?: boolean; timeout?: string },
  deps: LeaveCommandDeps = defaultDeps,
): Promise<number> {
  const root = resolveDataDir(opts.dataDir);
  const entry = findPairing(loadIndex(root), selector);
  const config = loadConfig(entryConfigPath(root, entry));
  const release = deps.proof(RUNNER_VERSION);
  const ca = release ? deps.instanceCa?.() : undefined;
  const result: LeaveResult = release
    ? await deps.leave({
        url: toLeaveUrl(config.serverUrl),
        token: config.runnerToken,
        hello: leaveHello(release),
        timeoutMs: timeoutOf(opts.timeout),
        ...(ca?.kind === 'ok' ? { ca: ca.pem } : {}),
      })
    : {
        outcome: 'refused',
        detail: 'this Guildwise app is not a signed release, so the server would refuse it',
      };
  const ok = result.outcome === 'left' || result.outcome === 'already_unlinked';
  if (opts.json) {
    deps.print(
      JSON.stringify({ outcome: result.outcome, detail: result.detail, serverUrl: config.serverUrl }),
    );
  } else if (result.outcome === 'left') {
    deps.print(
      `${entry.label} left ${config.serverUrl}: Guildwise unlinked it, released its cards and stopped accepting its token. ` +
        `Run \`${cliHint(`unpair ${entry.id}`)}\` to forget it on this machine.`,
    );
  } else if (result.outcome === 'already_unlinked') {
    deps.print(`${entry.label} was already unlinked on ${config.serverUrl}.`);
  } else {
    deps.print(
      `Could not tell ${config.serverUrl} (${result.detail}). Retire ${entry.label} in Guildwise by hand under Settings > Computers (${config.serverUrl.replace(/\/+$/, '')}/settings/computers).`,
    );
  }
  return ok ? 0 : 1;
}
