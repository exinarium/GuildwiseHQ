import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { inProcessIndexLoader } from '../src/graph/index-host.ts';
import { indexRepository } from '../src/graph/indexer.ts';
import { GraphJobError, runGraphJob } from '../src/graph/job.ts';
import { loadGraph } from '../src/graph/load.ts';
import { GraphIndex } from '../src/graph/query.ts';
import { fenceUntrusted } from '../src/graph/sanitize.ts';
import { GraphService, type GraphServiceDeps } from '../src/graph/service.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerNode, selfCommand } from '../src/shims.ts';
import { makeGraphRepo, writeFiles } from './graph-fixtures.ts';
import { cleanupTmp, sh, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The graph job in its real worker process (src/graph/worker.ts), as the installed runner runs it: the built
 * `dist/graph-worker.mjs` when `pnpm build` ran, else the source through the tsx hook.
 */
const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'graph-worker.mjs');
const workerCommand = existsSync(dist) ? [runnerNode(), dist] : selfCommand('graph-worker');

/**
 * Whether a worker process answers here at all. Some sandboxes do not let a child of the test process talk back over its
 * IPC channel (the child never runs); these tests then skip with that reason and run in CI and on a workstation.
 */
function probeWorker(timeoutMs = 20_000): Promise<string | null> {
  const [bin, ...pre] = workerCommand;
  return new Promise((done) => {
    const child = spawn(bin as string, pre, {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'advanced',
    });
    let err = '';
    child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(
        `the graph worker process does not answer here within ${timeoutMs} ms${err ? `: ${err.trim()}` : ''}`,
      );
    }, timeoutMs);
    child.on('message', () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      done(null);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      done(`the graph worker process cannot start: ${e.message}`);
    });
    child.send({ type: 'probe' });
  });
}

let skipReason: string | null = null;
beforeAll(async () => {
  skipReason = await probeWorker();
  if (skipReason) console.warn(`graph-offthread.test.ts skipped: ${skipReason}`);
}, 30_000);

const servers: IpcServer[] = [];
afterAll(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const scope = { vaultId: 'v1', folder: 'projects/toy', arm: 'on' as const };

function service(out: string, repoPath: string, extra: Partial<GraphServiceDeps> = {}) {
  const vaultDir = join(out, 'vault');
  const logs: string[] = [];
  const vaults = {
    vault: (id: string) => (id === 'v1' ? { vaultId: 'v1', storage: 'local' } : undefined),
    dir: () => vaultDir,
    exclusive: async <T>(_id: string, fn: (d: string) => Promise<T>) => fn(vaultDir),
    syncNow: async () => undefined,
  };
  const svc = new GraphService({
    paths: { graphCache: join(out, 'cache') } as never,
    vaults: vaults as never,
    findRepo: async () => ({ localPath: repoPath }) as never,
    version: '0.1.32',
    now: () => new Date('2026-12-25T08:00:00Z'),
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    workerCommand,
    indexLoader: inProcessIndexLoader,
    ...extra,
  });
  return { svc, vaultDir, logs };
}

const payload = (repoKey: string, extra: Record<string, unknown> = {}) => ({
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
  repoKey,
  remoteUrlNormalized: 'github.com/acme/fixture',
  repoName: 'fixture',
  projectKey: 'TOY',
  workingBranch: 'main',
  vault: { vaultId: 'v1', storage: 'local' as const, kind: 'project' as const, folder: 'projects/toy' },
  ...extra,
});

/** A made-up repository of `n` small TypeScript files in 70 folders, each calling the one before it. */
function largeRepo(n: number): { repo: string; commit: string } {
  const repo = tmp('aom-graph-large-');
  sh(repo, 'git', ['init', '-q', '-b', 'main']);
  const files: Record<string, string> = { 'package.json': '{"name":"large","version":"1.0.0"}\n' };
  for (let i = 0; i < n; i++) {
    const dir = `src/d${i % 70}`;
    const prev = i === 0 ? '' : `import { f${i - 1} } from '../d${(i - 1) % 70}/m${i - 1}.js';\n`;
    files[`${dir}/m${i}.ts`] =
      `${prev}export function f${i}(): number { return ${i === 0 ? '0' : `f${i - 1}() + 1`}; }\n`;
  }
  writeFiles(repo, files);
  sh(repo, 'git', ['add', '-A']);
  sh(repo, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'large']);
  return { repo, commit: sh(repo, 'git', ['rev-parse', 'HEAD']) };
}

/** The longest stall of this event loop while `fn` runs: the histogram's max and the largest gap of a 20 ms timer. */
async function measureStall<T>(fn: () => Promise<T>): Promise<{ result: T; maxMs: number; gapMs: number }> {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const t = performance.now();
    gap = Math.max(gap, t - last - 20);
    last = t;
  }, 20);
  try {
    const result = await fn();
    return { result, maxMs: h.max / 1e6, gapMs: gap };
  } finally {
    clearInterval(timer);
    h.disable();
  }
}

describe('the graph job runs in a worker process (the runner stays free)', () => {
  it('7,000 files: index and update never stall the event loop for 200 ms, and an aom graph query is answered during the update', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const { repo, commit } = largeRepo(7_000);
    const out = tmp('aom-graph-offthread-');
    const { svc, logs } = service(out, repo);

    const idx = await measureStall(() => svc.index(payload('large')));
    expect(idx.result).toMatchObject({ ok: true, commit });
    expect((idx.result as { files: number }).files).toBeGreaterThanOrEqual(7_000);
    expect(idx.maxMs).toBeLessThan(200);
    expect(idx.gapMs).toBeLessThan(200);

    // load the graph once (a query cost, not part of the update), as a shift's first `aom graph` does
    expect(await svc.rpc('graph.explain', { node: 'f3500' }, scope)).toMatchObject({ ok: true });

    // the aom command path: a shift's `aom graph query` goes through the runner's IPC server
    const ipc = new IpcServer();
    servers.push(ipc);
    await ipc.start();
    const token = ipc.registerShift({
      report: async () => ({ accepted: true, message: 'ok' }) as never,
      rpc: async (r) => svc.rpc(r.method, r.params, scope),
    });
    const said: string[] = [];
    const aomCtx: AomContext = {
      env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
      io: { out: (s) => said.push(s), err: (s) => said.push(s) },
      fetch,
      readFile: () => '',
    };

    writeFiles(
      repo,
      Object.fromEntries(
        [1, 2, 3, 4].map((i) => [
          `src/d${i}/m${i}.ts`,
          `export function f${i}(): number { return ${i * 10}; }\n`,
        ]),
      ),
    );
    sh(repo, 'git', ['add', '-A']);
    sh(repo, 'git', [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '-m',
      'merge TOY-1',
    ]);
    const head = sh(repo, 'git', ['rev-parse', 'HEAD']);

    const order: string[] = [];
    const upd = await measureStall(async () => {
      const update = svc
        .update(
          payload('large', {
            toCommit: head,
            merge: { ref: 'TOY-1', title: 'Four files', at: '2026-12-25T08:01:00.000Z' },
          }),
        )
        .then((r) => {
          order.push('update');
          return r;
        });
      const query = runAom(['graph', 'query', 'f4'], aomCtx).then((code) => {
        order.push('query');
        return code;
      });
      const [r, code] = await Promise.all([update, query]);
      return { r, code };
    });
    expect(upd.result.code).toBe(0);
    expect(said.join('\n')).toMatch(/f4/);
    expect(order[0]).toBe('query'); // answered while the update ran
    expect(upd.result.r).toMatchObject({ ok: true, commit: head, fullReindex: false, filesChanged: 4 });
    expect(upd.maxMs).toBeLessThan(200);
    expect(upd.gapMs).toBeLessThan(200);
    // only the changed files were parsed, in the worker; the log line names the phases
    const line = logs.find((l) => l.startsWith('graph updated'));
    expect(line).toMatch(/; parsed 4\)$/);
    console.info(
      `event-loop stall: index ${idx.maxMs.toFixed(1)} ms, update ${upd.maxMs.toFixed(1)} ms; ${logs.find((l) => l.startsWith('graph indexed'))}; ${line}`,
    );
  }, 300_000);

  it('a worker that crashes or times out: the runner logs it, keeps serving the old graph, and a later update succeeds', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const fx = makeGraphRepo();
    const out = tmp('aom-graph-crash-');
    let kill = false;
    const { svc, logs, vaultDir } = service(out, fx.repo, {
      onJobStart: (pid) => {
        if (kill) process.kill(pid, 'SIGKILL');
      },
    });
    expect(await svc.index(payload(fx.repoKey))).toMatchObject({ ok: true, commit: fx.commit });
    const before = await svc.rpc('graph.explain', { node: 'use' }, scope);
    expect(before).toMatchObject({ ok: true });

    writeFiles(fx.repo, { 'py/app/extra.py': 'def extra():\n    return 1\n' });
    sh(fx.repo, 'git', ['add', '-A']);
    sh(fx.repo, 'git', ['commit', '-q', '-m', 'merge TOY-2']);
    const head = sh(fx.repo, 'git', ['rev-parse', 'HEAD']);

    kill = true;
    expect(await svc.update(payload(fx.repoKey, { toCommit: head }))).toEqual({ ok: false, reason: 'error' });
    expect(logs.join('\n')).toMatch(
      /graph job for fixture failed; the previous graph stays: ended without an answer \(code none, signal SIGKILL\)/,
    );
    expect(await svc.rpc('graph.explain', { node: 'use' }, scope)).toEqual(before);

    // a job past its limit is killed the same way
    const slow = service(out, fx.repo, { jobTimeoutMs: 1 });
    expect(await slow.svc.update(payload(fx.repoKey, { toCommit: head }))).toEqual({
      ok: false,
      reason: 'error',
    });
    expect(slow.logs.join('\n')).toMatch(/timed out after 1 ms/);

    kill = false;
    expect(await svc.update(payload(fx.repoKey, { toCommit: head }))).toMatchObject({
      ok: true,
      commit: head,
    });
    expect(await svc.rpc('graph.explain', { node: 'extra' }, scope)).toMatchObject({ ok: true });
    expect(existsSync(join(vaultDir, 'projects/toy/graph/manifest.json'))).toBe(true);
  }, 120_000);

  it('a worker that is gone before it takes its job is reported from its exit, not from the failed send', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    if (process.platform !== 'linux') ctx.skip('needs /proc to see the worker gone');
    // a zombie (or no entry at all) means the worker's end of the IPC channel is closed: the send fails with EPIPE
    const gone = (pid: number) => {
      try {
        return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] === 'Z';
      } catch {
        return true;
      }
    };
    const job = runGraphJob({} as never, {
      command: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
      onStart: (pid) => {
        process.kill(pid, 'SIGKILL');
        while (!gone(pid)) {
          // spin until the kernel closed the worker's fds
        }
      },
    });
    await expect(job).rejects.toBeInstanceOf(GraphJobError);
    await expect(job).rejects.toThrow(
      /^ended without an answer \(code none, signal SIGKILL\); the job was not handed over: write EPIPE$/,
    );
  }, 30_000);

  it('aom graph query, impact, explain and path answer the same from a graph the worker built as from one built in process', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const fx = makeGraphRepo();
    const out = tmp('aom-graph-same-');
    const { svc } = service(out, fx.repo);
    expect(await svc.index(payload(fx.repoKey))).toMatchObject({ ok: true });
    const local = tmp('aom-graph-same-local-');
    await indexRepository({
      repoPath: fx.repo,
      repoKey: fx.repoKey,
      repoName: 'fixture',
      ref: 'main',
      graphDir: join(local, 'graph'),
      cacheDir: join(local, 'cache'),
      indexerVersion: '0.1.32',
      now: () => new Date('2026-12-25T08:00:00Z'),
    });
    const g = new GraphIndex(
      loadGraph(join(local, 'graph'), join(local, 'cache')) as NonNullable<ReturnType<typeof loadGraph>>,
    );
    const viaWorker = async (method: string, params: Record<string, unknown>) =>
      ((await svc.rpc(method, params, scope)) as { result: { text: string } }).result.text;
    const fenced = (s: string) => fenceUntrusted('code graph', s);
    for (const node of ['use', 'helper', 'Ledger', 'packages/core', 'round']) {
      expect(await viaWorker('graph.explain', { node })).toBe(fenced(g.explain(node)));
      expect(await viaWorker('graph.impact', { node, depth: 2 })).toBe(fenced(g.impact(node, 2)));
    }
    expect(await viaWorker('graph.query', { text: 'ledger total', budget: 1500 })).toBe(
      fenced(g.query('ledger total', { budget: 1500 }).text),
    );
    expect(await viaWorker('graph.path', { a: 'Ledger', b: 'format' })).toBe(
      fenced(g.path('Ledger', 'format')),
    );
    rmSync(local, { recursive: true, force: true });
  }, 120_000);
});
