import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inProcessIndexLoader } from '../src/graph/index-host.ts';
import { GraphService } from '../src/graph/service.ts';
import { runnerNode, selfCommand } from '../src/shims.ts';
import { SNAPSHOT_COMMIT, SNAPSHOT_PARENT, SNAPSHOT_PROBES } from './graph-snapshot-probes.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * `aom graph` answers on GuildwiseHQ itself at a fixed commit, against a snapshot recorded with the graph code from before
 * the graph worker process (fixtures/graph-snapshot-guildwisehq.json, recorded at 2bf3e0165 with the same questions). A
 * cold index of the whole repository takes a minute or more and CI clones may be shallow, so it runs only with
 * AOM_GRAPH_SNAPSHOT=1 and when this clone has the commit (AOM_GRAPH_SNAPSHOT_REPO names another clone).
 */
const here = dirname(fileURLToPath(import.meta.url));
const repoPath = process.env.AOM_GRAPH_SNAPSHOT_REPO ?? resolve(here, '..', '..', '..');
const hasCommit = (() => {
  try {
    execFileSync('git', ['-C', repoPath, 'cat-file', '-e', `${SNAPSHOT_COMMIT}^{commit}`], {
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', repoPath, 'cat-file', '-e', `${SNAPSHOT_PARENT}^{commit}`], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
})();
const enabled = process.env.AOM_GRAPH_SNAPSHOT === '1' && hasCommit;

const dist = resolve(here, '..', 'dist', 'graph-worker.mjs');
const workerCommand = existsSync(dist) ? [runnerNode(), dist] : selfCommand('graph-worker');

interface Snapshot {
  commit: string;
  answers: Array<{ method: string; params: Record<string, unknown>; text: string }>;
}

describe.skipIf(!enabled)(
  'aom graph answers on GuildwiseHQ at a fixed commit (snapshot from before the change)',
  () => {
    it('an update to the commit, in the worker process, answers exactly as the old code did', async () => {
      const snap = JSON.parse(
        readFileSync(join(here, 'fixtures', 'graph-snapshot-guildwisehq.json'), 'utf8'),
      ) as Snapshot;
      expect(snap.commit).toBe(SNAPSHOT_COMMIT);
      expect(snap.answers.map(({ method, params }) => ({ method, params }))).toEqual(SNAPSHOT_PROBES);

      const out = tmp('aom-graph-snapshot-');
      const logs: string[] = [];
      const service = (vault: string) =>
        new GraphService({
          paths: { graphCache: join(out, 'cache') } as never,
          vaults: {
            vault: (id: string) => (id === 'v1' ? { vaultId: 'v1', storage: 'local' } : undefined),
            dir: () => join(out, vault),
            exclusive: async <T>(_id: string, fn: (d: string) => Promise<T>) => fn(join(out, vault)),
            syncNow: async () => undefined,
          } as never,
          findRepo: async () => ({ localPath: repoPath }) as never,
          version: 'snapshot',
          now: () => new Date('2026-12-25T08:00:00Z'),
          log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
          workerCommand,
          indexLoader: inProcessIndexLoader,
        });
      const payload = (toCommit: string) => ({
        projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
        repoKey: 'guildwisehq',
        remoteUrlNormalized: 'github.com/acme/guildwisehq',
        repoName: 'GuildwiseHQ',
        projectKey: 'GWP',
        workingBranch: 'development',
        toCommit,
        vault: { vaultId: 'v1', storage: 'local' as const, kind: 'project' as const, folder: 'projects/toy' },
      });
      const scope = { vaultId: 'v1', folder: 'projects/toy', arm: 'on' as const };
      const ask = async (svc: GraphService) => {
        const answers = [];
        for (const p of SNAPSHOT_PROBES) {
          const r = (await svc.rpc(p.method, p.params, scope)) as {
            ok: boolean;
            result?: { text: string };
            error?: string;
          };
          answers.push({ ...p, text: r.ok ? (r.result?.text as string) : `error: ${r.error}` });
        }
        return answers;
      };

      // the graph at the commit before, then the update a merge of 3 files asks for
      const svc = service('a');
      expect(await svc.update(payload(SNAPSHOT_PARENT))).toMatchObject({ ok: true, commit: SNAPSHOT_PARENT });
      const h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      const u = await svc.update(payload(SNAPSHOT_COMMIT));
      h.disable();
      expect(u).toMatchObject({ ok: true, commit: SNAPSHOT_COMMIT, fullReindex: false, filesChanged: 3 });
      expect(h.max / 1e6).toBeLessThan(200);
      console.info(
        `GuildwiseHQ update ${SNAPSHOT_PARENT.slice(0, 9)}..${SNAPSHOT_COMMIT.slice(0, 9)}: longest event-loop stall ${(h.max / 1e6).toFixed(1)} ms; ${logs.findLast((l) => l.startsWith('graph updated'))}`,
      );
      expect(await ask(svc)).toEqual(snap.answers);

      // a full index of the same commit (warm facts cache) answers the same
      const full = service('b');
      expect(await full.update(payload(SNAPSHOT_COMMIT))).toMatchObject({ ok: true, fullReindex: true });
      expect(await ask(full)).toEqual(snap.answers);
    }, 900_000);
  },
);
