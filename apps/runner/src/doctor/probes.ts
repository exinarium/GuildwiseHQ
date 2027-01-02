import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';
import { CONNECTABLE_FORGES } from '@aom/shared';
import { execa } from 'execa';
import { sandboxState } from '../adapters/claude-policy.ts';
import { readOsRelease } from '../app-api/link.ts';
import { probeBwrap } from '../box/bwrap.ts';
import { t12Warning } from '../box/t12.ts';
import { declaredPorts, readShmContainers, shmSockets } from '../box/test-service-shm.ts';
import { loadConfig, type RunnerConfig } from '../config.ts';
import { fileAccessStore } from '../forge/github-access.ts';
import { defaultHost, gitConnections } from '../forge/index.ts';
import { privateGitHubDoctorState } from '../forge/private-gh.ts';
import { checkSsh } from '../forge/ssh.ts';
import { gitVersion } from '../git/git.ts';
import { scanAllRepos } from '../git/repo-scan.ts';
import { connectionLine } from '../health/connection.ts';
import { freeBytes } from '../health/disk.ts';
import { healthFetch, loadInstanceCa } from '../health/instance-ca.ts';
import { headlessAdapters } from '../integrations/headless.ts';
import { MergeCheckClient } from '../merge-check/client.ts';
import { mergeCheckSocket } from '../merge-check/service.ts';
import { entryConfigPath, entryDir, type PairingEntry } from '../pairings.ts';
import type { RunnerPaths } from '../paths.ts';
import { daemonSocket } from '../policy/docker-env.ts';
import { PasskeyStore } from '../policy/passkey-store.ts';
import { daemonIsRootless, trustedDockerCli } from '../policy/startup.ts';
import { PolicyStore, policyDir } from '../policy/store.ts';
import { probeLocalPort, type TestServicesSeen } from '../sandbox/test-services.ts';
import { RunnerKeys } from '../secrets/keys.ts';
import { adminDirOf, currentUser, instanceOfUser } from '../setup/admin-command.ts';
import { chromiumPdfRenderer } from '../storage/pdf.ts';
import { clamdClient } from '../storage/scan.ts';
import { ytDlpDoctorLines } from '../toolchain/extras.ts';
import { PgpTool } from '../toolchain/pgp-verify.ts';
import { pnpmDoctorLines } from '../toolchain/pnpm.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';
import { LocalPasskeyStore } from '../window/local-passkeys.ts';
import type { AiRuntime } from './checks/ai-sign-in.ts';
import type { DoctorProbes } from './run.ts';

/** The local test services the running runner recorded in its status file (none: an old or stopped runner). */
export function recordedTestServices(statusFile: string): Record<string, TestServicesSeen> | undefined {
  try {
    const s = JSON.parse(readFileSync(statusFile, 'utf8')) as {
      testServices?: Record<string, TestServicesSeen>;
    };
    return s.testServices && typeof s.testServices === 'object' ? s.testServices : undefined;
  } catch {
    return undefined;
  }
}

/** The AI runtimes doctor asks about: Claude always, Codex and Gemini when configured and not switched off. */
export function aiRuntimesOf(config: RunnerConfig | undefined): AiRuntime[] {
  const out: AiRuntime[] = ['claude-code'];
  if (config?.runtimes.codex && config.runtimes.codex.enabled !== false) out.push('codex');
  if (config?.runtimes.gemini && config.runtimes.gemini.enabled !== false) out.push('gemini');
  return out;
}

const tryConfig = (path: string): RunnerConfig | undefined => {
  try {
    return loadConfig(path);
  } catch {
    return undefined;
  }
};

/** `AOM_DOCTOR_TIMEOUT_SCALE` (tests only): shortens the new checks' timeouts, between 0.01 and 1. */
const timeoutScale = (raw: string | undefined): { timeoutScale?: number } => {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0.01 && n < 1 ? { timeoutScale: n } : {};
};

/** The real computer: every probe of `evaluateDoctor`. */
export function realDoctorProbes(o: {
  root: string;
  paths: RunnerPaths;
  others: PairingEntry[];
}): DoctorProbes {
  const { paths } = o;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const headless = () => headlessAdapters(paths);
  let adapters: ReturnType<typeof headlessAdapters> | undefined;
  const env = () => {
    adapters ??= headless();
    return adapters;
  };
  return {
    platform: platform(),
    nodeVersion: process.version,
    paths,
    others: o.others,
    gitVersion,
    loadConfig,
    clamdPing: (addr) => clamdClient(addr).ping(3000),
    pdfStatus: async () => {
      const r = chromiumPdfRenderer();
      const st = await r.status();
      await r.close();
      return st;
    },
    exists: existsSync,
    connectionLine: (f) => connectionLine(f),
    exec: async (bin, args, timeout) => {
      const r = await execa(bin, args, { reject: false, stdin: 'ignore', timeout }).catch(() => undefined);
      return r ? { exitCode: r.exitCode, stdout: String(r.stdout) } : undefined;
    },
    sandboxState: (cfg) => sandboxState(cfg),
    recordedTestServices,
    probeLocalPort,
    shmContainers: async (recorded) => {
      let policySocket: string | null = null;
      try {
        policySocket = daemonSocket(new PolicyStore().get(), uid);
      } catch {
        // no policy: the operator's sockets only
      }
      const sockets = shmSockets({ policySocket, env: process.env, uid });
      return readShmContainers(sockets, declaredPorts(recorded), 2000);
    },
    pgpFound: () => !!PgpTool.discover(),
    osRelease: () => readOsRelease(),
    ytDlpLines: () => ytDlpDoctorLines(),
    pnpmLines: () => pnpmDoctorLines(toolchainsRoot()),
    policy: () => new PolicyStore().get(),
    uid,
    rootlessDaemon: (sockPath) =>
      daemonIsRootless(
        sockPath,
        trustedDockerCli([
          join(adminDirOf(instanceOfUser(currentUser())), 'docker', 'docker'),
          '/usr/bin/docker',
        ]),
      ),
    probeBwrap: () => probeBwrap(),
    mergeCheck: async () => {
      const instance = instanceOfUser(currentUser());
      const unit = `/etc/systemd/system/guildwise-runner${instance ? `-${instance}` : ''}-merge-check.service`;
      if (!existsSync(unit)) return { unitInstalled: false, unavailable: undefined };
      try {
        const h = await new MergeCheckClient(mergeCheckSocket(o.root), 5_000).health();
        return { unitInstalled: true, unavailable: h.unavailable };
      } catch {
        return { unitInstalled: true, unavailable: undefined };
      }
    },
    usernsRestricted: () => {
      try {
        return readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
      } catch {
        return false;
      }
    },
    t12Warning: (dockerHost) =>
      t12Warning({ ...process.env, ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}) }),
    sealingKeyId: () => new RunnerKeys(join(paths.secrets, 'runner-key.pem')).publicKey.keyId,
    scanAllRepos: (roots) => scanAllRepos(roots),
    loadInstanceCa: () => loadInstanceCa(),
    healthFetch: (url, pem) => healthFetch(url, pem),
    otherConfig: (p) => tryConfig(entryConfigPath(o.root, p)),
    otherDir: (p) => entryDir(o.root, p),

    ...timeoutScale(process.env.AOM_DOCTOR_TIMEOUT_SCALE),
    freeBytes: () => freeBytes(paths.root),
    gitConnections: async () => {
      const forge = env().env.forge;
      return gitConnections(forge, {});
    },
    liveSsh: async (host) => {
      const forge = env().env.forge;
      if (!forge.ssh) return 'unknown';
      const provider = CONNECTABLE_FORGES.find((f) => defaultHost(f) === host);
      return (await checkSsh(forge.exec, forge.ssh, { provider, host })).state;
    },
    github: () =>
      privateGitHubDoctorState(
        paths.root,
        async (bin, args, env) => {
          const r = await execa(bin, args, {
            reject: false,
            stdin: 'ignore',
            timeout: 15_000,
            env,
            extendEnv: false,
            all: true,
          });
          return { exitCode: r.exitCode ?? 1, output: String(r.all ?? '') };
        },
        fileAccessStore(paths.root).read(),
      ),
    ai: {
      runtimes: aiRuntimesOf(tryConfig(paths.config)),
      status: async (kind) => {
        const st = await env().adapters.get(kind)?.status('');
        return st ? { state: st.state, ...(st.account ? { account: st.account } : {}) } : undefined;
      },
    },
    passkey: {
      policy: () => new PolicyStore().get(),
      offers: () => new PasskeyStore().offers(),
      workstationId: tryConfig(paths.config)?.workstationId,
      localPasskeys: () => new LocalPasskeyStore(policyDir()).list().length,
    },
    virtualization: {
      platform: platform(),
      osRelease: () => {
        try {
          return readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim();
        } catch {
          return null;
        }
      },
      env: process.env,
      windows: async () => {
        const ps = await execa(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '@{h=(Get-CimInstance Win32_ComputerSystem).HypervisorPresent; f=(Get-CimInstance Win32_Processor | Select -First 1).VirtualizationFirmwareEnabled} | ConvertTo-Json -Compress',
          ],
          { reject: false, stdin: 'ignore', timeout: 15_000 },
        ).catch(() => undefined);
        if (!ps || ps.exitCode !== 0) return null;
        let v: { h?: unknown; f?: unknown };
        try {
          v = JSON.parse(String(ps.stdout)) as { h?: unknown; f?: unknown };
        } catch {
          return null;
        }
        const wsl = await execa('wsl.exe', ['--status'], {
          reject: false,
          stdin: 'ignore',
          timeout: 15_000,
        }).catch(() => undefined);
        return {
          hypervisor: v.h === true,
          firmware: typeof v.f === 'boolean' ? v.f : null,
          wsl: !!wsl && wsl.exitCode === 0,
        };
      },
    },
  };
}
