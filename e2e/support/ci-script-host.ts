import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHost } from '../../apps/runner/src/host.ts';
import { createLogger } from '../../apps/runner/src/log.ts';
import { runnerPaths } from '../../apps/runner/src/paths.ts';
import { defaultAuthority, type LocalAuthority } from '../../apps/runner/src/policy/authority.ts';
import type { CiRunPayload } from '../../packages/shared/src/delivery/ci-run.ts';
import { answerKey, ciRunResult, recordReceivedCiRun, type CiAnswers } from './ci-script.ts';

/**
 * The scripted CI workstation of the CI-gate spec: the product's own `RunnerHost` in mock mode (as `start()` in
 * apps/runner/src/cli.ts builds it), with exactly two deliberate differences:
 *  - every Runner's `ciExec.run` answers from `answers.json` in AOM_E2E_CI_SCRIPT (keyed `repo@commit`) instead of running
 *    the checks in a sandbox, and logs each command it receives to `received.jsonl`;
 *  - the test authority approves held `deploy.*` commands at once, as if the Owner had approved the recipe on the site.
 * Everything else (commit probe with submodule pins, vault, CI checks approval, recipe, deploy checkout) is the real thing.
 * It prints one JSON line `{ pid }` when it is up.
 */
async function main(): Promise<void> {
  const dataDir = process.env.AOM_RUNNER_HOME;
  const dir = process.env.AOM_E2E_CI_SCRIPT;
  if (!dataDir) throw new Error('AOM_RUNNER_HOME is required');
  if (!dir) throw new Error('AOM_E2E_CI_SCRIPT is required');
  if (process.env.AOM_RUNNER_MOCK !== '1') throw new Error('AOM_RUNNER_MOCK=1 is required');
  const paths = runnerPaths(dataDir);
  const log = createLogger(paths.runnerLog, true);
  const file = defaultAuthority();
  const authority: LocalAuthority = {
    policy: () => file.policy(),
    devopsGranted: (o, a) => file.devopsGranted(o, a),
    takeOwnerTurn: () => false,
    autoApprove: (kind) => kind.startsWith('deploy.'),
  };
  const host = new RunnerHost({ root: paths.root, log, mock: true, runnerOptions: { authority } });
  await host.start();

  const readAnswers = (): CiAnswers => {
    const f = join(dir, 'answers.json');
    try {
      return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as CiAnswers) : {};
    } catch {
      return {};
    }
  };
  const scripted = async (p: CiRunPayload) => {
    recordReceivedCiRun(dir, { repo: p.repo.name, commit: p.commit, runId: p.runId });
    const key = answerKey(p.repo.name, p.commit);
    const deadline = Date.now() + 120_000;
    for (;;) {
      const a = readAnswers()[key];
      if (a) return ciRunResult(p, a);
      if (Date.now() > deadline) {
        return {
          runId: p.runId,
          outcome: 'error' as const,
          error: `no scripted answer for ${key}`,
          commit: p.commit,
          sha256: p.sha256,
          jobs: [],
          durationMs: 0,
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const patched = new WeakSet<object>();
  const patch = () => {
    for (const r of host.running.values()) {
      if (patched.has(r.runner)) continue;
      patched.add(r.runner);
      r.runner.ciExec.run = scripted;
    }
  };
  patch();
  setInterval(patch, 200).unref();

  process.stdout.write(`${JSON.stringify({ pid: process.pid })}\n`);
  const stop = async () => {
    await host.stop().catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  void host.fatal.then(() => void stop());
}

main().catch((err) => {
  process.stderr.write(
    `scripted CI host failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
