import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ToolBoxPlan, toolBoxArgs, toolBoxExecutor } from '../src/box/tool-box.ts';
import type { ExecOptions, Executor } from '../src/toolchain/exec.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function host(kind: 'stub' | 'plain' | 'dangling') {
  const root = tmp('tbdns');
  const res = join(root, 'run', 'systemd', 'resolve');
  mkdirSync(res, { recursive: true });
  mkdirSync(join(root, 'etc'), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  const stub = join(res, 'stub-resolv.conf');
  const conf = join(root, 'etc', 'resolv.conf');
  if (kind === 'stub') {
    writeFileSync(stub, 'nameserver 127.0.0.53\n');
    symlinkSync(stub, conf);
  } else if (kind === 'plain') writeFileSync(conf, 'nameserver 1.1.1.1\n');
  else symlinkSync(join(res, 'gone.conf'), conf);
  const plan: ToolBoxPlan = { writable: [], repoDirs: [], home: join(root, 'home'), resolvConf: conf };
  return { root, stub, plan };
}

const spy = () => {
  const calls: Array<{ cmd: string; opts?: ExecOptions }> = [];
  const base: Executor = {
    async run(cmd, _a, opts) {
      calls.push({ cmd, opts });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return { base, calls };
};

describe('tool box DNS', () => {
  it('binds the resolved file read-only and never /run or /run/user', () => {
    const { root, stub, plan } = host('stub');
    const a = toolBoxArgs(plan, undefined);
    const i = a.findIndex((x, k) => x === '--ro-bind' && a[k + 1] === stub && a[k + 2] === stub);
    expect(i).toBeGreaterThan(-1);
    for (const bad of [
      '/run',
      '/run/user',
      join(root, 'run'),
      join(root, 'run', 'systemd'),
      join(root, 'run', 'systemd', 'resolve'),
    ])
      expect(a).not.toContain(bad);
    expect(a.some((x, k) => x === '--bind' && a[k + 1] === stub)).toBe(false);
  });

  it('adds nothing for a plain resolv.conf', () => {
    const { root, plan } = host('plain');
    const a = toolBoxArgs(plan, undefined);
    expect(a.some((x) => x.startsWith(join(root, 'run')))).toBe(false);
    expect(a.some((x) => x.startsWith(join(root, 'etc')))).toBe(false);
  });

  it('refuses a network command at once without a usable resolver', async () => {
    const { plan } = host('dangling');
    const { base, calls } = spy();
    const r = await toolBoxExecutor(base, plan).run('npm', ['install', '-g', 'pnpm'], { needsDns: true });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/^no DNS inside the tool box: .*resolv\.conf points .*/);
    expect(calls).toHaveLength(0);
  });

  it('still runs probes without needsDns', async () => {
    const { plan } = host('dangling');
    const { base, calls } = spy();
    await toolBoxExecutor(base, plan).run('node', ['--version']);
    expect(calls).toHaveLength(1);
  });
});
