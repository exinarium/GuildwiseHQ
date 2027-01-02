import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, hostname, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadProgress } from '../src/box/tree-hash.ts';

// loaded in the runner's own order (the toolchain modules before the tool box), as the runner's entry does
const { toolchainsRoot } = await import('../src/toolchain/user-install.ts');
const { DEVOPS_TOOLCHAINS_DIR } = await import('../src/box/tool-box.ts');
const { DigestCache, rootTreeHash, WARM_CONCURRENCY, warmTree } = await import('../src/box/tree-hash.ts');
const { ensurePolicyKey } = await import('../src/policy/integrity.ts');

// measure-tool-check.ts [folder] [--concurrency n]: how long the first check of a tool folder takes on a first start
// (nothing kept) and on a second start (the kept digests of the first). Read only: the pins, the policy folder and the
// cache of the runner are never touched; everything it writes stays in a temporary folder that it removes.
const args = process.argv.slice(2);
let concurrency = WARM_CONCURRENCY;
let folder: string | undefined;
for (let i = 0; i < args.length; i++) {
  const a = args[i] as string;
  if (a === '--concurrency') concurrency = Number(args[++i]);
  else folder = a;
}
if (!Number.isInteger(concurrency) || concurrency < 1) {
  console.error('usage: measure-tool-check.ts [folder] [--concurrency n]');
  process.exit(2);
}
const root = folder ?? toolchainsRoot();
const exclude = [join(root, DEVOPS_TOOLCHAINS_DIR)];
const tmp = mkdtempSync(join(tmpdir(), 'measure-tool-check-'));

const run = async (
  label: string,
): Promise<{ entries: number; bytes: number; ms: number; verdict: string }> => {
  const cache = new DigestCache(join(tmp, 'digests.json'), tmp);
  const progress: ReadProgress = { entries: 0, bytes: 0 };
  const t0 = performance.now();
  await warmTree(root, cache, { exclude, concurrency, progress, racyMs: 0 });
  const r = rootTreeHash(root, { cache, exclude, budgetBytes: Number.POSITIVE_INFINITY });
  const ms = performance.now() - t0;
  console.log(
    `${label}: ${(ms / 1000).toFixed(1)} s, ${progress.entries} entries, ${progress.bytes} bytes read, ${r.kind}`,
  );
  return { ...progress, ms, verdict: r.kind };
};

try {
  ensurePolicyKey(tmp);
  const first = await run('first start');
  const second = await run('second start');
  const [l1, l5, l15] = loadavg();
  console.log(
    JSON.stringify({
      folder: root,
      entries: first.entries,
      bytes: first.bytes,
      concurrency,
      firstStartS: +(first.ms / 1000).toFixed(1),
      secondStartS: +(second.ms / 1000).toFixed(1),
      verdictSame: first.verdict === second.verdict,
      host: hostname(),
      cpus: cpus().length,
      load: [l1, l5, l15].map((x) => +(x as number).toFixed(1)),
    }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
