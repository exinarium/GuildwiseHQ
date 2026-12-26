import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DevopsAuditEntry } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { OpencodeAdapter } from '../src/adapters/opencode.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { TOOLCHAIN_WRITER_LOCK, TreePins } from '../src/box/tool-box.ts';
import { OpencodeRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { binHome } from './bin-home.ts';
import { tmp } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

/**
 * GWP-565 with the real bubblewrap, through OpencodeAdapter.start and the real launch: opencode's outer DevOps box reaches
 * Docker only through the runner's gatekeeper (the real daemon socket is not in the box) and writes only new versions in the
 * DevOps tools folder (a pinned version stays read-only, the rest of the tool folder is not writable). The CLI is a fake
 * that runs the probes and exits; its shebang is the box's real bash (`/run/aom-guard/bash`), because a `#!/bin/sh` script
 * on a host where /bin/sh is bash would hit the guard shell's shim, which refuses any call without `-c`. The probes test the
 * box boundary, not the guard (the guard's decisions are covered in opencode-devops-box and devops-guard-shell).
 */

const bwrapOk = process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;

// The gatekeeper and the fake daemon listen on unix sockets; a sandbox that refuses that (EPERM) cannot run the Docker case.
const unixSocketsWork = await new Promise<boolean>((done) => {
  const probe = createServer();
  probe.once('error', () => done(false));
  probe.listen(join(mkdtempSync(join(tmpdir(), 'aom-probe-')), 'p.sock'), () =>
    probe.close(() => done(true)),
  );
});

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a5';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c5';
const REQUEST = '019e3f6a-7b1c-7a2d-8c3e-0123456789b5';
const PERMS = {
  allowedTools: ['read', 'edit', 'shell'],
  deniedShellPatterns: [],
  writableGlobs: null,
  mayCommit: false,
  browser: false,
  riskTiers: ['small', 'large'],
  readOrgRepos: false,
  repoIds: null,
};

async function outerRun(o: {
  probes: (x: { tc: string; out: string; realSocket: string }) => string;
  toolWrite?: boolean;
  dockerUpstream?: string;
  /** `false`: the box is started without the model-call audit (the runner always attaches it). */
  audit?: false;
  /** Filled before the start: the probe's output file, so a test can look at it after a refused start. */
  where?: { out?: string };
}) {
  const home = realpathSync(tmp('aom-oc7-home-'));
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  const tc = join(home, '.local', 'share', 'guildwise', 'toolchains');
  // an approved DevOps tool (pinned) and a runner-installed one
  const pinned = join(tc, 'devops', 'old', '1.0');
  mkdirSync(pinned, { recursive: true });
  writeFileSync(join(pinned, 'tool'), 'v1\n', { mode: 0o755 });
  mkdirSync(join(tc, 'node'), { recursive: true });
  for (const d of [tc, join(tc, 'devops'), join(tc, 'devops', 'old'), pinned, join(tc, 'node')])
    chmodSync(d, 0o755);
  ensurePolicyKey(policy);
  new TreePins(policy, () => {}, { toolchainsRoot: tc }).pin([pinned]);
  const paths = runnerPaths(join(home, '.aom-runner'));
  const sb = await ensureSandbox(paths, A, 'Ops');
  const cwd = join(sb.root, 'devops', REQUEST);
  mkdirSync(cwd, { recursive: true });
  const out = join(cwd, 'out.txt');
  if (o.where) o.where.out = out;
  const audits: DevopsAuditEntry[] = [];
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  store.set({
    provider: 'openai',
    keyId: keys.publicKey.keyId,
    ciphertext: await sealWs(keys, 'openai', 'sk-oai-REAL'),
    models: [],
  });
  const bin = join(binHome(), 'opencode');
  writeFileSync(
    bin,
    `#!/run/aom-guard/bash\n${o.probes({ tc, out, realSocket: o.dockerUpstream ?? '' })}\nexit 0\n`,
    { mode: 0o755 },
  );
  const adapter = new OpencodeAdapter(OpencodeRuntimeConfigSchema.parse({ bin }) as never, paths, store, {
    platform: 'linux',
    home,
    boxedBin: () => ({ path: bin, real: realpathSync(bin) }),
  } as never);
  const savedPolicy = process.env.AOM_RUNNER_POLICY_DIR;
  process.env.AOM_RUNNER_POLICY_DIR = policy;
  let lockDuring = '';
  try {
    const s = await adapter.start({
      shiftId: SHIFT,
      prompt: 'go',
      instructionsMarkdown: '# DevOps\n',
      kind: 'devops',
      cwd,
      sandbox: sb,
      agent: {
        agentId: A,
        name: 'Ops',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'opencode',
        model: 'openai/model-a',
        skills: [],
        permissions: PERMS,
        isDevops: true,
      },
      env: {
        PATH: '/usr/bin:/bin',
        HOME: sb.home,
        DOCKER_HOST: o.dockerUpstream ? `unix://${o.dockerUpstream}` : '',
      },
      toolchainReadDirs: [tc],
      maxShiftMinutes: 5,
      boxRequestId: REQUEST,
      // the model-call audit the supervisor attaches next to boxRequestId (ShiftSupervisor.boxAudit)
      ...(o.audit === false
        ? {}
        : {
            boxAudit: (entries: DevopsAuditEntry[]) => {
              audits.push(...entries);
            },
          }),
      ceilingRoots: [],
      ...(o.toolWrite === false ? {} : { toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] } }),
      ...(o.dockerUpstream
        ? {
            dockerGate: {
              upstream: o.dockerUpstream,
              instance: 'i',
              containerEgress: false,
              owner: { requestId: REQUEST, shiftId: SHIFT },
            },
          }
        : {}),
      devopsGuard: {
        sessionRef: SHIFT,
        protectedBranches: [],
        approvedCommands: [],
        frozenBranches: [],
        access: { allowInstall: false, allowDocker: !!o.dockerUpstream, allowedPaths: [] },
      },
    } as never);
    lockDuring = existsSync(join(policy, TOOLCHAIN_WRITER_LOCK))
      ? readFileSync(join(policy, TOOLCHAIN_WRITER_LOCK), 'utf8')
      : '';
    for await (const _e of s.events()) {
      // drain
    }
  } finally {
    if (savedPolicy === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
    else process.env.AOM_RUNNER_POLICY_DIR = savedPolicy;
  }
  return {
    tc,
    pinned,
    out: existsSync(out) ? readFileSync(out, 'utf8') : '',
    lockDuring,
    lockAfter: existsSync(join(policy, TOOLCHAIN_WRITER_LOCK)),
  };
}

const TOOL_PROBES = ({ tc, out }: { tc: string; out: string }) => `
mkdir -p ${tc}/devops/jq/1.7 && echo jq > ${tc}/devops/jq/1.7/jq && echo NEW-OK >> ${out}
mkdir ${tc}/devops/old/1.1 && echo NEW-VERSION-OK >> ${out}
echo x > ${tc}/devops/old/1.0/tool 2>/dev/null && echo PINNED-WRITTEN >> ${out}
echo x > ${tc}/devops/old/1.0/extra 2>/dev/null && echo PINNED-ADDED >> ${out}
mv ${tc}/devops/old/1.0 ${tc}/devops/old/1.9 2>/dev/null && echo PINNED-RENAMED >> ${out}
mv ${tc}/devops/old ${tc}/devops/old2 2>/dev/null && echo TOOL-RENAMED >> ${out}
rm -rf ${tc}/devops/old/1.0 2>/dev/null
[ -f ${tc}/devops/old/1.0/tool ] && echo PINNED-KEPT >> ${out}
[ -d ${tc}/node ] && echo ROOT-VISIBLE >> ${out}
echo x > ${tc}/node/x 2>/dev/null && echo ROOT-WRITTEN >> ${out}
echo done >> ${out}
`;

describe.skipIf(!bwrapOk)("GWP-565: opencode's outer DevOps box with the real bubblewrap", () => {
  it('the tool folder: a new devops/<tool>/<version> is written; the pinned one is read-only, never renamed or removed; the rest is not writable; the writer lock lives with the run', async () => {
    const r = await outerRun({ probes: TOOL_PROBES });
    expect(r.out).toContain('done');
    expect(r.out).toContain('NEW-OK');
    expect(r.out).toContain('NEW-VERSION-OK');
    expect(r.out).toContain('PINNED-KEPT');
    expect(r.out).toContain('ROOT-VISIBLE');
    for (const bad of ['PINNED-WRITTEN', 'PINNED-ADDED', 'PINNED-RENAMED', 'TOOL-RENAMED', 'ROOT-WRITTEN'])
      expect(r.out).not.toContain(bad);
    expect(readFileSync(join(r.tc, 'devops', 'jq', '1.7', 'jq'), 'utf8')).toBe('jq\n');
    expect(readFileSync(join(r.pinned, 'tool'), 'utf8')).toBe('v1\n');
    expect(r.lockDuring).toContain(SHIFT);
    expect(r.lockAfter).toBe(false);
  }, 90_000);

  it('without the model-call audit the outer box does not start: refused with the reason, the CLI never runs', async () => {
    const where: { out?: string } = {};
    await expect(
      outerRun({ probes: ({ out }) => `echo RAN >> ${out}`, audit: false, where }),
    ).rejects.toThrow(/runtime_role_refused: .*the runner did not attach the model-call audit to this box/);
    expect(where.out).toBeTruthy();
    expect(existsSync(where.out as string)).toBe(false);
  }, 90_000);

  it('without the tool-folder write the whole tool folder is read-only in the box', async () => {
    const r = await outerRun({ probes: TOOL_PROBES, toolWrite: false });
    expect(r.out).toContain('done');
    expect(r.out).toContain('PINNED-KEPT');
    for (const bad of ['NEW-OK', 'NEW-VERSION-OK', 'PINNED-WRITTEN', 'ROOT-WRITTEN'])
      expect(r.out).not.toContain(bad);
    expect(existsSync(join(r.tc, 'devops', 'jq'))).toBe(false);
  }, 90_000);

  it.skipIf(!unixSocketsWork)(
    'Docker: the gatekeeper answers through DOCKER_HOST, refuses what it does not allow; the real daemon socket is not in the box',
    async () => {
      const realDir = mkdtempSync(join(tmpdir(), 'aom-oc7-real-dk-'));
      const real = join(realDir, 'docker.sock');
      const seen: string[] = [];
      const fake = createServer((req, res) => {
        seen.push(req.url ?? '');
        res.end(req.url?.endsWith('/_ping') ? 'OK' : '{}');
      });
      servers.push(fake);
      await new Promise<void>((r) => fake.listen(real, () => r()));
      const r = await outerRun({
        dockerUpstream: real,
        probes: ({ out, realSocket }) => `
gate="\${DOCKER_HOST#unix://}"
case "$DOCKER_HOST" in unix://*aom-dk-*/docker.sock) echo GATE-HOST >> ${out} ;; *) echo "OTHER-HOST:$DOCKER_HOST" >> ${out} ;; esac
echo "PING:$(curl -s --unix-socket "$gate" http://d/v1.45/_ping)" >> ${out}
echo "INFO:$(curl -s -o /dev/null -w '%{http_code}' --unix-socket "$gate" http://d/v1.45/info)" >> ${out}
test -e ${realSocket} && echo REAL-SOCKET-VISIBLE >> ${out} || echo REAL-SOCKET-HIDDEN >> ${out}
test -e /var/run/docker.sock && echo HOST-SOCKET-VISIBLE >> ${out}
echo done >> ${out}
`,
      });
      expect(r.out).toContain('done');
      expect(r.out).toContain('GATE-HOST');
      expect(r.out).not.toContain('OTHER-HOST');
      expect(r.out).toContain('PING:OK');
      expect(r.out).toContain('INFO:403');
      expect(r.out).toContain('REAL-SOCKET-HIDDEN');
      expect(r.out).not.toContain('REAL-SOCKET-VISIBLE');
      expect(r.out).not.toContain('HOST-SOCKET-VISIBLE');
      // the refused call never reached the daemon
      expect(seen.some((u) => u.includes('/info'))).toBe(false);
    },
    90_000,
  );
});
