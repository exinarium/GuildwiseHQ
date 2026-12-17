import type { RunPlan } from '../runs/plan.ts';
import type { Starter } from '../stacks/catalogue.ts';
import { fillArgv, fillText } from '../stacks/command.ts';

/** The dependency install of each runtime (a fresh run worktree has no installed packages). */
export const STARTER_DEPS_CMD: Record<string, string[]> = {
  node: ['npm', 'install'],
  python: ['uv', 'sync'],
  ruby: ['bundle', 'install'],
  php: ['composer', 'install'],
  dotnet: ['dotnet', 'restore'],
  go: ['go', 'mod', 'download'],
};

/**
 * The test copy's run plan for a starter: replayed by the runner with no model call. Null when the starter has nothing
 * to start (the step does not apply).
 */
export function runPlanForStarter(starter: Starter, repoId: string, slug: string): RunPlan | null {
  const s = starter.start;
  if (s.kind === 'none') return null;
  const runtime = starter.identify.runtime;
  const deps = runtime ? STARTER_DEPS_CMD[runtime] : undefined;
  const portTemplate = (t: string) => t.replaceAll('{port}', '${port}');
  const cmd = fillArgv(s.argv, { name: slug }).map(portTemplate);
  const env = Object.fromEntries(
    Object.entries(s.env ?? {}).map(([k, v]) => [k, portTemplate(fillText(v, { name: slug }))]),
  );
  return {
    version: 1,
    repos: [{ repoId }],
    setup: deps ? [{ name: 'install', repoId, cwd: '.', cmd: deps, timeoutSec: 1200, when: 'always' }] : [],
    services: [
      s.kind === 'http'
        ? {
            name: 'app',
            repoId,
            cwd: '.',
            cmd,
            env,
            ports: [{ name: 'web', default: s.defaultPort }],
            health: { kind: 'http', url: `http://127.0.0.1:\${port}${s.path}`, expect: '2xx' },
            startTimeoutSec: s.readyWithinSec,
            after: [],
            docker: false,
          }
        : {
            name: 'app',
            repoId,
            cwd: '.',
            cmd,
            env,
            ports: [],
            health: { kind: 'none', graceSec: Math.min(s.aliveSec, 300) },
            startTimeoutSec: 300,
            after: [],
            docker: false,
          },
    ],
    notes: '',
  };
}
