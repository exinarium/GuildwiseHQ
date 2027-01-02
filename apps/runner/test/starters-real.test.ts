import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { commandText, STARTERS, type Starter } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { depsBoxPlan, toolBoxExecutor } from '../src/box/tool-box.ts';
import { detectStacks, identifyStarters, viewOf } from '../src/toolchain/detect.ts';
import { realExecutor } from '../src/toolchain/exec.ts';
import { TOOLS } from '../src/toolchain/stacks.ts';
import {
  createStarter,
  installStarterDeps,
  StarterError,
  startStarter,
  stopStarter,
  waitReady,
} from '../src/toolchain/starter-run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The real create-and-start test of the stack catalogue (docs/STACK-CATALOGUE.md "Re-verifying"). It creates every
 * starter in the runner's deps box (stdin closed, a timeout per step), checks the identify files, installs the
 * dependencies, starts the test copy and waits for its start condition. It needs the network, the pinned tools and
 * bubblewrap, so it runs only when AOM_STARTERS_REAL=1 (never as part of the normal suite):
 *
 *   AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts
 *   AOM_STARTERS_ONLY=go,django   (optional: only these ids)
 *   AOM_STARTERS_ROOTS=/a:/b      (tool folders mounted read-only in the box; default: the user-space toolchains root)
 */
const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' }).status === 0;
const enabled = process.env.AOM_STARTERS_REAL === '1' && bwrapOk;
const only = (process.env.AOM_STARTERS_ONLY ?? '').split(',').filter(Boolean);

const toolchainsRoot = join(homedir(), '.local', 'share', 'guildwise', 'toolchains');
const roots = (process.env.AOM_STARTERS_ROOTS ?? toolchainsRoot)
  .split(delimiter)
  .filter((r) => existsSync(r));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** The tools must be installed at exactly the pinned version: the catalogue is verified with those. */
function checkTools(starter: Starter): void {
  for (const t of starter.tools) {
    const spec = TOOLS[t.tool];
    if (!spec) throw new StarterError(starter.id, 'tools', t.tool, `no runner tool ${t.tool}`);
    let found = '';
    for (const c of spec.checks({}, 'linux', undefined)) {
      const r = spawnSync(c.cmd, c.args, {
        encoding: 'utf8',
        env: { ...process.env, PATH: pathWithTools() },
      });
      const m = c.version?.exec(`${r.stdout}${r.stderr}`);
      if (r.status === 0 && m?.[1]) {
        found = m[1];
        break;
      }
    }
    if (found !== t.version)
      throw new StarterError(
        starter.id,
        'tools',
        `${t.name} ${t.version}`,
        `${t.name} ${t.version} not found (found ${found || 'nothing'})`,
      );
  }
}

const pathWithTools = () =>
  [...roots.flatMap((r) => [join(r, 'bin')]), process.env.PATH ?? ''].filter(Boolean).join(delimiter);

describe.skipIf(!enabled).sequential('every starter is created and started', () => {
  const list = STARTERS.filter((s) => only.length === 0 || only.includes(s.id));
  it.each(list.map((s) => [s.id, s] as const))(
    '%s',
    async (_id, starter) => {
      const base = realpathSync(tmp('aom-starter-'));
      const parent = join(base, 'work');
      const home = join(base, 'home');
      mkdirSync(parent);
      mkdirSync(home);
      const exec = toolBoxExecutor(realExecutor, depsBoxPlan(roots, parent, home, toolchainsRoot));
      let run: ReturnType<typeof startStarter> | undefined;
      try {
        checkTools(starter);
        const project = await createStarter(starter, parent, 'demo', exec);
        expect(identifyStarters(viewOf(project)), `${starter.id}: identify`).toEqual([starter.id]);
        const rt = starter.identify.runtime;
        if (rt)
          expect(
            detectStacks(viewOf(project)).map((d) => d.id),
            `${starter.id}: runtime`,
          ).toContain(rt);
        await installStarterDeps(starter, project, exec);
        if (starter.start.kind === 'none') {
          expect(existsSync(join(project, '.git')), `${starter.id}: .git`).toBe(true);
          expect(readdirSync(project), `${starter.id}: only .git`).toEqual(['.git']);
          return;
        }
        const port = await freePort();
        run = startStarter(starter.start, project, port, { PATH: pathWithTools() });
        const ready = await waitReady(starter.start, run, port);
        if (!ready.ok)
          throw new StarterError(
            starter.id,
            'start',
            commandText([{ kind: 'run', cwd: 'project', argv: starter.start.argv }], { name: 'demo', port }),
            `${ready.detail}\n${run.output()}`,
          );
      } finally {
        if (run) await stopStarter(run);
        rmSync(base, { recursive: true, force: true });
      }
    },
    20 * 60_000,
  );
});
