import { join } from 'node:path';
import { type SandboxState, sandboxDoctorLines } from '../adapters/claude-policy.ts';
import type { BwrapProbe } from '../box/bwrap.ts';
import { type ShmContainer, shmDoctorLines } from '../box/test-service-shm.ts';
import { type RunnerConfig, RunnerConfigSchema } from '../config.ts';
import type { ScannedRepo } from '../git/repo-scan.ts';
import { withRemote } from '../git/repo-scan.ts';
import { caLine, type InstanceCa, tlsHint } from '../health/instance-ca.ts';
import type { PairingEntry } from '../pairings.ts';
import type { Policy } from '../policy/schema.ts';
import type { TestServicesSeen } from '../sandbox/test-services.ts';
import { type PdfStatus, pdfRepairable, pdfStatusText } from '../storage/pdf.ts';
import type { DoctorLine } from '../toolchain/extras.ts';
import { instanceId } from './ids.ts';
import { type Evaluated, type LegacyOk, stateOfLegacy, type TextLine } from './types.ts';

export interface ExecResult {
  exitCode: number | undefined;
  stdout: string;
}

/** Everything the doctor's existing checks read from the computer; `realLegacyProbes` in probes.ts is the real one. */
export interface LegacyProbes {
  platform: NodeJS.Platform;
  nodeVersion: string;
  paths: { config: string; root: string; status: string; secrets: string };
  others: PairingEntry[];
  gitVersion(): Promise<{ raw: string; major: number; minor: number } | null>;
  loadConfig(path: string): RunnerConfig;
  clamdPing(addr: string): Promise<boolean>;
  pdfStatus(): Promise<PdfStatus>;
  exists(path: string): boolean;
  connectionLine(statusFile: string): { ok: LegacyOk; detail: string } | null;
  /** Runs `<bin> <args>` (no stdin); undefined when it could not start. */
  exec(bin: string, args: string[], timeoutMs: number): Promise<ExecResult | undefined>;
  sandboxState(cfg: RunnerConfig['runtimes']['claude-code']): SandboxState;
  recordedTestServices(statusFile: string): Record<string, TestServicesSeen> | undefined;
  probeLocalPort(host: string, port: number): Promise<boolean>;
  shmContainers(recorded: Record<string, TestServicesSeen>): Promise<ShmContainer[] | null>;
  pgpFound(): boolean;
  ytDlpLines(): Promise<DoctorLine[]>;
  /** The tool folder's pnpm (GHSA-jg5c-8mvg-5wph): none when Guildwise installed no pnpm. */
  pnpmLines(): DoctorLine[];
  policy(): Policy;
  uid: number | null;
  rootlessDaemon(sockPath: string): Promise<boolean>;
  probeBwrap(): BwrapProbe;
  /** Linux: is the merge-check unit installed, and what does the service answer (null: ready, a reason: it cannot run jobs, undefined: no answer)? */
  mergeCheck?(): Promise<{ unitInstalled: boolean; unavailable: string | null | undefined }>;
  /** Linux: `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` is 1 (the `userns-bwrap` admin fix applies). */
  usernsRestricted?(): boolean;
  t12Warning(dockerHost: string | undefined): string | null;
  sealingKeyId(): string;
  scanAllRepos(roots: string[]): Promise<ScannedRepo[]>;
  loadInstanceCa(): InstanceCa;
  healthFetch(url: URL, pem: string | undefined): Promise<{ ok: boolean; status: number }>;
  otherConfig(o: PairingEntry): RunnerConfig | undefined;
  otherDir(o: PairingEntry): string;
}

export interface LegacyResult {
  evals: Evaluated[];
  config: RunnerConfig | undefined;
  /** The scanned clones (none when the config could not be read). */
  scanned: ScannedRepo[];
}

const WINDOWS_DETAIL_TAIL = ' Full steps: docs/RUNNER.md, "Windows: run the runner inside WSL2".';
/** Max record detail length (the schema's limit). */
const MAX_DETAIL = 600;
const clip = (s: string): string => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL - 3)}...` : s);
/** `<project> <service>` of a test service line: the record's instance. */
const serviceKey = (detail: string): string => detail.split(' ').slice(0, 2).join(' ');

/** The doctor's checks as they were before preflight records: same lines, same order, now with a record each. */
export async function evaluateLegacy(p: LegacyProbes): Promise<LegacyResult> {
  const evals: Evaluated[] = [];
  // The administrator fix for a box that cannot start because user namespaces are restricted (read once, Linux only).
  let restricted: boolean | undefined;
  const bwrapFix = (ok: LegacyOk): 'userns-bwrap' | undefined => {
    if (ok === true || p.platform !== 'linux') return undefined;
    restricted ??= p.usernsRestricted?.() ?? false;
    return restricted ? 'userns-bwrap' : undefined;
  };
  const line = (ok: LegacyOk, name: string, detail: string, id: string, title: string, fixId?: string) => {
    evals.push({
      record: { id, title, detail: clip(detail), state: stateOfLegacy(ok), ...(fixId ? { fixId } : {}) },
      lines: [{ ok, name, detail }],
    });
  };
  const nodeMajor = Number(p.nodeVersion.replace(/^v/, '').split('.')[0]);
  line(nodeMajor >= 22, 'node', p.nodeVersion, 'node', 'Node.js');
  const g = await p.gitVersion();
  line(
    !!g && (g.major > 2 || (g.major === 2 && g.minor >= 40)),
    'git',
    g ? `${g.raw} (need >= 2.40)` : 'not found',
    'git',
    'Git',
  );

  let config: RunnerConfig | undefined;
  try {
    config = p.loadConfig(p.paths.config);
    line(true, 'config', p.paths.config, 'config', 'Runner settings');
  } catch (err) {
    line(false, 'config', err instanceof Error ? err.message : String(err), 'config', 'Runner settings');
  }
  if (config?.uploadScan.enabled) {
    const addr = config.uploadScan.clamd;
    let up = false;
    try {
      up = await p.clamdPing(addr);
    } catch {
      // an address that does not parse is reported as not reachable
    }
    line(
      up,
      'clamd',
      up ? `clamd reachable at ${addr}` : `clamd not reachable at ${addr}`,
      'upload-scanner',
      'Upload scanner',
    );
  }
  {
    const st = await p.pdfStatus();
    line(
      st.ready ? true : 'warn',
      'PDF renderer',
      pdfStatusText(st),
      'pdf-renderer',
      'PDF renderer',
      pdfRepairable(st) ? 'install-pdf-renderer' : undefined,
    );
    const old = join(p.paths.root, 'browsers');
    if (p.exists(old))
      line(
        true,
        'PDF renderer',
        `${old} is no longer used and can be removed`,
        'pdf-renderer-old-folder',
        'PDF renderer',
      );
  }
  {
    const conn = p.connectionLine(p.paths.status);
    if (conn)
      line(conn.ok, 'server connection', conn.detail, 'server-connection', 'Connected to the organization');
  }
  const claudeBin = config?.runtimes['claude-code'].bin ?? 'claude';
  const c = await p.exec(claudeBin, ['--version'], 10_000);
  line(
    c && c.exitCode === 0 ? true : 'warn',
    'claude',
    c && c.exitCode === 0
      ? String(c.stdout).trim()
      : `\`${claudeBin}\` not found (only needed for the claude-code runtime)`,
    'claude-cli',
    'Claude Code',
  );
  const sbCfg = config?.runtimes['claude-code'] ?? RunnerConfigSchema.shape.runtimes.parse({})['claude-code'];
  // Handoff checks (GWP-248): probe each declared loopback service now, from outside any sandbox (1 s each).
  const recorded = p.recordedTestServices(p.paths.status);
  const live = recorded
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(recorded).map(async ([k, v]) => [
            k,
            {
              ...v,
              decisions: await Promise.all(
                (v.decisions ?? []).map(async (d) => ({
                  ...d,
                  answering: await p.probeLocalPort(d.host, d.port).catch(() => false),
                })),
              ),
            },
          ]),
        ),
      )
    : undefined;
  const socat = await p.exec('socat', ['-V'], 10_000);
  const sandboxLines = sandboxDoctorLines(p.sandboxState(sbCfg), p.platform, live, {
    socat: !!socat && socat.exitCode === 0,
  });
  const windowsSteps: TextLine[] = [];
  for (const l of sandboxLines) {
    if (l.name === 'windows' || (windowsSteps.length > 0 && l.name.trim() === '')) {
      windowsSteps.push(l);
      continue;
    }
    if (windowsSteps.length > 0 && !evals.some((e) => e.record.id === 'sandbox-windows-steps'))
      evals.push(windowsRecord(windowsSteps));
    if (l.name === 'sandbox') line(l.ok, l.name, l.detail, 'sandbox', 'Private space', bwrapFix(l.ok));
    else if (l.name === 'test service')
      line(l.ok, l.name, l.detail, instanceId('test-service', serviceKey(l.detail)), 'Test service');
    else if (l.name === 'test services') line(l.ok, l.name, l.detail, 'test-services', 'Test services');
    else if (l.name === 'handoff checks' && l.detail.startsWith('socat '))
      line(l.ok, l.name, l.detail, 'handoff-check-socat', 'Handoff checks');
    else line(l.ok, l.name, l.detail, instanceId('handoff-check', serviceKey(l.detail)), 'Handoff checks');
  }
  if (windowsSteps.length > 0 && !evals.some((e) => e.record.id === 'sandbox-windows-steps'))
    evals.push(windowsRecord(windowsSteps));
  // Shared memory of a Postgres test service (docs/RUNNER.md "Local test services"): read-only, 2 s per request.
  if (recorded && p.platform !== 'win32') {
    const containers = await p.shmContainers(recorded).catch(() => null);
    for (const l of shmDoctorLines(recorded, containers))
      line(
        l.ok,
        l.name,
        l.detail,
        instanceId('test-service-shm', serviceKey(l.detail)),
        'Test service shared memory',
      );
  }
  const d = await p.exec('docker', ['--version'], 10_000);
  line(
    d && d.exitCode === 0 ? true : 'warn',
    'docker',
    d && d.exitCode === 0 ? String(d.stdout).trim() : 'not found (optional)',
    'docker-cli',
    'Docker',
  );
  // `aom fetch-pinned` checks OpenPGP signatures with the host's gpg and gpgv (minisign needs no binary)
  const pgp = p.pgpFound();
  line(
    pgp ? true : 'warn',
    'pinned fetch',
    pgp
      ? 'gpg and gpgv found (OpenPGP checks of aom fetch-pinned work)'
      : 'gpg/gpgv not found: OpenPGP checks of aom fetch-pinned are refused (apt install gnupg gpgv / brew install gnupg)',
    'pinned-fetch',
    'Pinned downloads',
  );
  // [S5] the toolchains yt-dlp only (never PATH); leftover copies on PATH are named as not used.
  let unused = 0;
  for (const l of await p.ytDlpLines()) {
    if (l.name === 'yt-dlp')
      line(l.ok, l.name, l.detail, 'yt-dlp', 'yt-dlp', l.ok === true ? undefined : 'install-yt-dlp');
    else line(l.ok, l.name, l.detail, `yt-dlp-unused:${++unused}`, 'yt-dlp');
  }
  for (const l of p.pnpmLines()) line(l.ok, l.name, l.detail, 'pnpm', 'pnpm');
  // The runner's Docker (deps-without-sudo §4): its own rootless daemon, the accepted installed or shared one, or none.
  if (p.platform !== 'win32') {
    const pol = p.policy();
    const docker = (ok: LegacyOk, detail: string, fixId?: 'set-up-docker') =>
      line(ok, 'docker', detail, 'docker-daemon', 'Docker', fixId);
    if (pol.docker === 'rootless' && p.uid !== null) {
      const sockPath = `/run/user/${p.uid}/docker.sock`;
      (await p.rootlessDaemon(sockPath))
        ? docker(true, `the runner's own rootless daemon (${sockPath})`)
        : docker(
            'warn',
            `the runner's rootless daemon is not running: as this user run \`systemctl --user start docker\`, or run the installer again`,
            'set-up-docker',
          );
    } else if (pol.docker === 'shared')
      docker(
        'warn',
        `the shared rootless daemon ${pol.sharedDocker?.socket ?? pol.dockerHost ?? '?'} (accepted at install: runners that share it can each control the other's containers)`,
      );
    else if (pol.docker === 'host') docker('warn', 'the installed Docker daemon (root-equivalent, accepted)');
    else docker(true, 'none for this runner');
    // quiet-approvals Rework 1 (REVIEW S4): DevOps needs its safety box; say plainly when it cannot start here
    if (p.platform === 'linux') {
      const bw = p.probeBwrap();
      line(
        bw.ok ? true : 'warn',
        'devops box',
        bw.ok
          ? `${bw.reason} (the DevOps safety box can start)`
          : `DevOps cannot work on this computer yet: ${bw.reason}`,
        'devops-box',
        'DevOps safety box',
        bwrapFix(bw.ok ? true : 'warn'),
      );
    }
    if (p.platform === 'linux' && p.mergeCheck) {
      const mc = await p.mergeCheck();
      const title = 'Merge check';
      if (!mc.unitInstalled)
        line(
          'warn',
          'merge check',
          'the merge-check service is not installed: the tests run after the merge only (administrator fix merge-check-unit)',
          'merge-check',
          title,
          'merge-check-unit',
        );
      else if (mc.unavailable === undefined)
        line('warn', 'merge check', 'the merge-check service does not answer', 'merge-check', title);
      else if (mc.unavailable)
        line(
          'warn',
          'merge check',
          `the merge-check service cannot run jobs: ${mc.unavailable}`,
          'merge-check',
          title,
        );
      else
        line(
          true,
          'merge check',
          'the merge-check service runs and has its job limits',
          'merge-check',
          title,
        );
    }
    // quiet-approvals T12: the runner's daemon also runs a Guildwise server stack (accepted for a local UAT only)
    if (pol.docker !== 'none') {
      const t12 = p.t12Warning(pol.dockerHost);
      if (t12) line('warn', 'docker', t12, 'docker-server-stack', 'Docker');
    }
  }
  // The workstation sealing key (provider keys, target secrets are sealed with it): the Workstations page shows its id.
  try {
    const keyId = p.sealingKeyId();
    line(
      true,
      'sealing key',
      `${keyId} (the Workstations page shows the same id)`,
      'sealing-key',
      'Sealing key',
    );
  } catch (err) {
    line(
      'warn',
      'sealing key',
      err instanceof Error ? err.message : String(err),
      'sealing-key',
      'Sealing key',
    );
  }
  let scanned: ScannedRepo[] = [];
  if (config) {
    scanned = await p.scanAllRepos(config.repoRoots);
    const repos = withRemote(scanned);
    line(
      repos.length > 0 ? true : 'warn',
      'repos',
      `${repos.length} found under ${config.repoRoots.length} root(s)`,
      'repos',
      'Repositories',
    );
    for (const b of scanned.filter((r) => r.broken))
      line(
        false,
        'repo',
        `${b.localPath} is broken: ${b.broken} (remove the empty placeholder files in its .git, or re-clone it)`,
        instanceId('repo-broken', b.localKey || b.localPath),
        'Repository',
      );
    // runner-bare-bin: a hand run has no NODE_EXTRA_CA_CERTS; the instance CA the unit passes is trusted for these fetches only
    const ca = p.loadInstanceCa();
    const caPem = ca.kind === 'ok' ? ca.pem : undefined;
    const cl = caLine(ca);
    if (cl) line(cl.ok, 'server CA', cl.detail, 'server-ca', 'Server certificate');
    try {
      const res = await p.healthFetch(new URL('/api/health', config.serverUrl), caPem);
      line(
        res.ok,
        'server',
        `${config.serverUrl} /api/health -> HTTP ${res.status}`,
        'server-health',
        'Connected to the organization',
      );
    } catch (err) {
      line(
        false,
        'server',
        `${config.serverUrl} unreachable: ${tlsHint(err, ca)}`,
        'server-health',
        'Connected to the organization',
      );
    }
    for (const o of p.others) {
      const oc = p.otherConfig(o);
      if (!oc) {
        line(
          false,
          `pairing ${o.id}`,
          `no readable config in ${p.otherDir(o)}`,
          instanceId('pairing-config', o.id),
          'Other organization',
        );
        continue;
      }
      const id = instanceId('pairing-server', o.id);
      try {
        const res = await p.healthFetch(new URL('/api/health', oc.serverUrl), caPem);
        line(
          res.ok,
          `server (${o.label})`,
          `${oc.serverUrl} /api/health -> HTTP ${res.status}${o.disabled ? `; ${o.disabled} by the server` : ''}`,
          id,
          'Other organization',
        );
      } catch (err) {
        line(
          false,
          `server (${o.label})`,
          `${oc.serverUrl} unreachable: ${tlsHint(err, ca)}`,
          id,
          'Other organization',
        );
      }
    }
  }
  return { evals, config, scanned };
}

/** The Windows steps: one record, seven text lines. */
function windowsRecord(lines: TextLine[]): Evaluated {
  const first = lines[0]?.detail ?? '';
  return {
    record: {
      id: 'sandbox-windows-steps',
      title: 'Private space on Windows',
      detail: clip(`${first}${WINDOWS_DETAIL_TAIL}`),
      state: 'needs_you',
      fixId: 'install-wsl2',
    },
    lines: [...lines],
  };
}
