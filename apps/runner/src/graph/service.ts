import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import {
  type GraphIndexPayload,
  type GraphIndexResult,
  type GraphOrgPayload,
  type GraphOrgResult,
  type GraphScope,
  type IpcRpcResponse,
  isSafeVaultFolder,
  type OrgGraphScope,
} from '@aom/shared';
import { type Logger, nullLogger } from '../log.ts';
import type { RunnerPaths } from '../paths.ts';
import type { VaultManager } from '../vaults/manager.ts';
import { briefQueryText, cardHints } from './brief.ts';
import { GraphIndexError, type IndexOutcome } from './core.ts';
import {
  GraphLoadError,
  type IndexHandle,
  type IndexLoader,
  type IndexRequest,
  workerIndexLoader,
} from './index-host.ts';
import { type GraphJobSpec, runGraphJob } from './job.ts';
import {
  assembleOrgGraph,
  describeDrafts,
  type OrgProject,
  type OrgSourceGraph,
  readOrgGraph,
  routeRequest,
  writeOrgGraph,
} from './org.ts';
import { type GraphJob, GraphJobQueue } from './queue.ts';
import { fenceUntrusted } from './sanitize.ts';
import { manifestPath } from './store.ts';
import {
  type PreparedJob,
  prepareIndex,
  prepareUpdate,
  type UpdateOutcome,
  updateOutcome,
} from './update.ts';

export interface GraphServiceDeps {
  paths: RunnerPaths;
  vaults: VaultManager;
  /** The local clone of a repository by its normalized remote URL. */
  findRepo: (remoteUrlNormalized: string) => Promise<{ localPath: string } | undefined>;
  /** `RUNNER_VERSION`: stamped into the manifest. */
  version: string;
  log?: Logger;
  now?: () => Date;
  /** Runs one graph job (default: the graph worker process, `runGraphJob`). A seam for tests. */
  runJob?: (spec: GraphJobSpec) => Promise<IndexOutcome>;
  /** The limit of one graph job before its worker is killed (default 15 minutes). */
  jobTimeoutMs?: number;
  /** Called with the graph worker's pid when a job starts (tests). */
  onJobStart?: (pid: number) => void;
  /** The command that starts the graph worker (default `selfCommand('graph-worker')`). */
  workerCommand?: string[];
  /** Loads a project's query index (default: a worker thread per index, `workerIndexLoader`). A seam for tests. */
  indexLoader?: IndexLoader;
  /** The limit of one index load in the worker (default 120 seconds). */
  indexLoadTimeoutMs?: number;
  /** Called with every index worker once it is created (tests). */
  onIndexWorker?: (w: Worker) => void;
}

/**
 * The query index of one project graph (one graph dir): the last good one, the one being built, and the previous one while
 * it finishes its answers. Never more than two indexes at a time.
 */
interface IndexSlot {
  current?: { key: string; handle: IndexHandle };
  loading?: { key: string; abort: AbortController; done: Promise<IndexHandle | null> };
  retiring?: Promise<void>;
  /** The project folder, for the log. */
  label?: string;
  /** The key of the last failed load that was logged (one line per key, not per query). */
  loggedFailure?: string;
}

/**
 * The runner's side of the project graph (docs/design/project-graphs.md sections 5 to 7). `index` answers the server's
 * `graph.index` and `graph.update` commands: it reads the clone at a commit, writes the graph into the project vault, and
 * tells the server only counts and a commit (never anything derived from code).
 */
export class GraphService {
  private readonly log: Logger;
  private readonly slots = new Map<string, IndexSlot>();
  /** Graph directories a job is writing right now: `acquire` keeps serving the index it has. */
  private readonly writing = new Set<string>();
  private readonly queue = new GraphJobQueue((job) => this.runQueued(job));
  private readonly indexLoader: IndexLoader;

  constructor(private readonly deps: GraphServiceDeps) {
    this.log = deps.log ?? nullLogger;
    this.indexLoader =
      deps.indexLoader ??
      workerIndexLoader({
        ...(deps.indexLoadTimeoutMs !== undefined ? { timeoutMs: deps.indexLoadTimeoutMs } : {}),
        ...(deps.onIndexWorker ? { onWorker: deps.onIndexWorker } : {}),
      });
  }

  /** The `graph/` directory of a project inside its vault folder. */
  graphDir(vaultDir: string, folder: string): string {
    return join(vaultDir, ...folder.split('/'), 'graph');
  }

  get cacheDir(): string {
    return this.deps.paths.graphCache;
  }

  /** `graph.index`: a full index of one repository into the project vault. */
  index(payload: GraphIndexPayload): Promise<GraphIndexResult> {
    return this.execute(payload, false);
  }

  /**
   * `graph.update`: the graph of one repository brought to a merge commit (section 6 of the design). Without a target
   * commit it is a full index.
   */
  update(payload: GraphIndexPayload): Promise<GraphIndexResult> {
    return this.execute(payload, !!payload.toCommit);
  }

  /**
   * Checks the request and queues it (src/graph/queue.ts): one job per repository at a time, a newer merge replaces a
   * waiting one, and the work itself runs in the graph worker process, so the runner's event loop stays free.
   */
  private async execute(payload: GraphIndexPayload, isUpdate: boolean): Promise<GraphIndexResult> {
    if (!isSafeVaultFolder(payload.vault.folder)) return { ok: false, reason: 'no_vault' };
    const repo = await this.deps.findRepo(payload.remoteUrlNormalized);
    if (!repo) return { ok: false, reason: 'no_clone' };
    if (!this.deps.vaults.vault(payload.vault.vaultId)) return { ok: false, reason: 'no_vault' };
    this.remember(payload);
    return this.queue.submit(this.jobKey(payload), payload, isUpdate);
  }

  private jobKey(payload: GraphIndexPayload): string {
    return `${payload.vault.vaultId}|${payload.vault.folder}|${payload.repoKey}`;
  }

  /** Runs one queued job: the git preflight here, the O(files) work in the graph worker. */
  private async runQueued(job: GraphJob): Promise<GraphIndexResult> {
    const { vaults } = this.deps;
    const { payload, isUpdate } = job;
    const t0 = Date.now();
    try {
      const repo = await this.deps.findRepo(payload.remoteUrlNormalized);
      if (!repo) return { ok: false, reason: 'no_clone' };
      const v = vaults.vault(payload.vault.vaultId);
      if (!v) return { ok: false, reason: 'no_vault' };
      const base = {
        repoPath: repo.localPath,
        repoKey: payload.repoKey,
        repoName: payload.repoName,
        ref: payload.workingBranch,
        cacheDir: this.cacheDir,
        indexerVersion: this.deps.version,
      };
      let jobGraphDir: string | undefined;
      const out = await vaults.exclusive(payload.vault.vaultId, async (dir) => {
        const graphDir = this.graphDir(dir, payload.vault.folder);
        jobGraphDir = graphDir;
        const update = isUpdate && !!payload.toCommit;
        const prepared: PreparedJob = update
          ? await prepareUpdate({
              ...base,
              graphDir,
              toCommit: payload.toCommit as string,
              merges: job.merges.filter((m) => m.commit !== payload.toCommit || m.ref !== payload.merge?.ref),
              ...(payload.merge
                ? {
                    work: {
                      ref: payload.merge.ref,
                      title: payload.merge.title,
                      at: payload.merge.at,
                      paths: [],
                    },
                  }
                : {}),
            })
          : await prepareIndex({ ...base, graphDir, merges: job.merges });
        if ('done' in prepared) return prepared.done;
        const { now: _now, ...spec } = prepared.job;
        const nowIso = (this.deps.now ?? (() => new Date()))().toISOString();
        this.writing.add(graphDir);
        let outcome: IndexOutcome;
        try {
          outcome = await this.runJob({ ...spec, nowIso });
        } finally {
          this.writing.delete(graphDir);
        }
        return prepared.update ? updateOutcome(prepared.update, outcome) : outcome;
      });
      const durationMs = Date.now() - t0;
      // a loaded index of this graph starts its reload now; queries are answered from the old one meanwhile
      if (jobGraphDir) this.refresh(jobGraphDir);
      // the vault's own sync commits and pushes what changed (a repository vault); a local folder has nothing to sync
      if (v.storage !== 'local' && out.written + out.deleted > 0) void vaults.syncNow(payload.vault.vaultId);
      const ph = out.phases;
      this.log.info(
        `graph ${isUpdate ? 'updated' : 'indexed'} ${payload.repoName}: ${out.files} files, ${out.nodes} nodes, ${out.edges} edges in ${durationMs} ms (${out.written} written, ${out.unchanged} unchanged; tree ${ph.tree}, cache ${ph.cacheLoad}/${ph.cacheSave}, files ${ph.files} (parse ${ph.parse}), build ${ph.build}, render ${ph.render}, write ${ph.write}; parsed ${out.parsed})`,
      );
      if (out.parseFailures > 0)
        this.log.warn(`graph: the parser failed on ${out.parseFailures} files: ${out.firstParseFailure}`);
      const u = 'fullReindex' in out ? (out as UpdateOutcome) : undefined;
      return {
        ok: true,
        commit: out.commit,
        files: out.files,
        nodes: out.nodes,
        edges: out.edges,
        modules: out.modules,
        indexerVersion: this.deps.version,
        durationMs,
        ...(u
          ? {
              ...(u.fromCommit ? { fromCommit: u.fromCommit } : {}),
              filesChanged: u.filesChanged,
              fullReindex: u.fullReindex,
            }
          : {}),
      };
    } catch (err) {
      if (err instanceof GraphIndexError) return { ok: false, reason: err.code };
      // the message may name a path: it stays in the runner's log and never reaches the server
      this.log.warn(
        `graph job for ${payload.repoName} failed; the previous graph stays: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, reason: 'error' };
    }
  }

  private runJob(spec: GraphJobSpec): Promise<IndexOutcome> {
    if (this.deps.runJob) return this.deps.runJob(spec);
    return runGraphJob(spec, {
      ...(this.deps.jobTimeoutMs !== undefined ? { timeoutMs: this.deps.jobTimeoutMs } : {}),
      ...(this.deps.onJobStart ? { onStart: this.deps.onJobStart } : {}),
      ...(this.deps.workerCommand ? { command: this.deps.workerCommand } : {}),
    });
  }

  // ------------------------------------------------------------------------------------------- regeneration

  private get jobsFile(): string {
    return join(this.cacheDir, 'jobs.json');
  }

  /** The last index request per repository, kept so a graph the vault sync had to discard can be rebuilt without the server. */
  private remember(payload: GraphIndexPayload): void {
    try {
      const jobs = this.readJobs();
      jobs[this.jobKey(payload)] = {
        ...payload,
        fromCommit: undefined,
        toCommit: undefined,
        merge: undefined,
      };
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(this.jobsFile, JSON.stringify(jobs));
    } catch {
      // regeneration then waits for the server's next request
    }
  }

  private readJobs(): Record<string, GraphIndexPayload> {
    try {
      return existsSync(this.jobsFile)
        ? (JSON.parse(readFileSync(this.jobsFile, 'utf8')) as Record<string, GraphIndexPayload>)
        : {};
    } catch {
      return {};
    }
  }

  /**
   * A sync of the vault resolved a conflict in generated graph files by itself (design section 4: they are never a desk
   * item): the graph of that folder is rebuilt from the clones, and the next sync commits the result.
   */
  async regenerate(vaultId: string, folders: string[]): Promise<number> {
    let n = 0;
    for (const job of Object.values(this.readJobs())) {
      if (job.vault.vaultId !== vaultId || !folders.includes(job.vault.folder)) continue;
      const r = await this.index(job);
      if (r.ok) n++;
    }
    return n;
  }

  // ---------------------------------------------------------------------------------- the organization graph

  /**
   * `graph.org`: builds the organization graph from the project graphs this workstation can read and writes it to
   * `org/graph/` of the organization vault (docs/design/project-graphs.md section 8). The answer to the server is counts.
   */
  async buildOrg(payload: GraphOrgPayload): Promise<GraphOrgResult> {
    const { vaults } = this.deps;
    const v = vaults.vault(payload.vault.vaultId);
    if (!v) return { ok: false, reason: 'no_vault' };
    try {
      const projects: OrgProject[] = [];
      for (const p of payload.projects) {
        // the slice the organization graph reads, from the index worker; a worker that dies here fails the build.
        // Fresh: this runs right after a graph update, so it waits for the new index rather than reading the old one.
        const h = p.graph
          ? await this.acquire(
              { vaultId: p.graph.vaultId, folder: p.graph.folder, arm: 'on' },
              { fresh: true },
            )
          : null;
        projects.push({
          projectId: p.projectId,
          key: p.key,
          name: p.name,
          retired: p.retired,
          graph: h ? await h.ask<OrgSourceGraph>({ op: 'org' }) : null,
        });
      }
      const g = assembleOrgGraph(projects, payload.assertions);
      const wr = await vaults.exclusive(payload.vault.vaultId, async (dir) =>
        writeOrgGraph(dir, g, this.deps.version),
      );
      if (v.storage !== 'local' && wr.written + wr.deleted > 0) void vaults.syncNow(payload.vault.vaultId);
      this.log.info(
        `organization graph: ${projects.length} projects (${projects.filter((p) => p.graph).length} with a graph), ${g.derived.length} derived links, ${wr.written} files written`,
      );
      return {
        ok: true,
        projects: projects.length,
        withGraph: projects.filter((p) => p.graph).length,
        drafts: g.derived.filter((d) => d.status === 'draft').length,
        links: g.derived.length + g.assertions.length,
      };
    } catch (err) {
      this.log.warn(`organization graph failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * `aom ceo route "<request>"`: the projects and areas a request belongs to, from `org/graph/` of the organization vault
   * on this workstation. Read-only; null when the graph is not here.
   */
  route(scope: OrgGraphScope | undefined, request: string, opts: { drafts?: boolean } = {}): string | null {
    if (!scope || !this.deps.vaults.vault(scope.vaultId)) return null;
    const data = readOrgGraph(this.deps.vaults.dir(scope.vaultId));
    if (!data) return null;
    return fenceUntrusted(
      'organization graph',
      opts.drafts ? describeDrafts(data) : routeRequest(data, request),
    );
  }

  // ------------------------------------------------------------------------------------------------ queries

  /**
   * The loaded index of a project, from the vault's shards (docs/design/project-graphs.md section 7). It lives in a worker
   * thread of its own (src/graph/index-host.ts), so reading the files and building the index never stops the runner. When
   * the manifest changed, a new index is built beside the old one and the old one keeps answering until the new one is
   * ready (stale-while-reload). Only a project never loaded before waits for its load. Null when nothing is indexed here
   * (no clone of the vault on this workstation, or no index yet), or when the load failed and no earlier index exists.
   *
   * `fresh`: the caller needs the graph as it is on disk now (the organization graph, built right after an update), so
   * it waits for the load of a changed manifest instead of taking the old index; still without blocking the runner. A
   * load superseded by a newer one is followed to that one. Only a load that fails falls back to the last good index.
   */
  async acquire(scope: GraphScope, opts: { fresh?: boolean } = {}): Promise<IndexHandle | null> {
    if (!isSafeVaultFolder(scope.folder) || !this.deps.vaults.vault(scope.vaultId)) return null;
    const dir = this.graphDir(this.deps.vaults.dir(scope.vaultId), scope.folder);
    const slot = this.slots.get(dir) ?? this.slots.set(dir, {}).get(dir);
    if (!slot) return null;
    for (let round = 0; ; round++) {
      // a job is writing this graph: the loaded one stays in use until it is done (the manifest is written last)
      if (slot.current && this.writing.has(dir)) return slot.current.handle;
      const key = this.manifestKey(dir);
      // graph files gone or unreadable: the last good index stays in use
      if (key === null) return slot.current?.handle ?? null;
      if (slot.current?.key === key) return slot.current.handle;
      const loading = this.startLoad(dir, scope.folder, slot, key);
      if (slot.current && !opts.fresh) return slot.current.handle;
      const handle = await loading;
      if (handle) return handle;
      // the load was superseded by a newer one: wait for that one (bounded, in case updates keep coming)
      if (!slot.loading || round >= MAX_SUPERSEDED_WAITS) return slot.current?.handle ?? null;
    }
  }

  /** Whether a project's graph can be read here (loads it when it was not, without blocking the runner). */
  async hasGraph(scope: GraphScope): Promise<boolean> {
    return !!(await this.acquire(scope));
  }

  /** A job rewrote this graph: when an index of it is loaded, the new one starts loading now (not awaited). */
  refresh(dir: string): void {
    const slot = this.slots.get(dir);
    if (!slot?.current) return;
    const key = this.manifestKey(dir);
    if (key !== null && key !== slot.current.key) void this.startLoad(dir, slot.label ?? dir, slot, key);
  }

  /** Releases every index (runner shutdown, tests). */
  async stop(): Promise<void> {
    const waits: Promise<unknown>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.loading) {
        slot.loading.abort.abort();
        waits.push(slot.loading.done);
      }
      if (slot.current) waits.push(slot.current.handle.close());
      if (slot.retiring) waits.push(slot.retiring);
      slot.current = undefined;
    }
    this.slots.clear();
    await Promise.allSettled(waits);
  }

  private manifestKey(dir: string): string | null {
    try {
      const st = statSync(manifestPath(dir));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  /**
   * Loads the index of `dir` at manifest `key`, at most one load per graph dir at a time: a load for another key
   * supersedes a running one (aborted, and its worker gone, before the new one starts), and a new load waits for the
   * previous index to be released, so a graph dir never holds more than two indexes. On success the slot points to the new
   * index at once and the old one is closed after its answers in flight. A failed load keeps the last good index, is logged
   * once per key, and is tried again on the next query or update. Never rejects.
   */
  private startLoad(dir: string, folder: string, slot: IndexSlot, key: string): Promise<IndexHandle | null> {
    if (slot.loading?.key === key) return slot.loading.done;
    slot.label = folder;
    const prev = slot.loading;
    prev?.abort.abort();
    const entry: NonNullable<IndexSlot['loading']> = {
      key,
      abort: new AbortController(),
      done: Promise.resolve(null),
    };
    slot.loading = entry;
    const { signal } = entry.abort;
    entry.done = (async (): Promise<IndexHandle | null> => {
      if (prev) await prev.done;
      if (slot.retiring) await slot.retiring;
      if (signal.aborted) return null;
      let handle: IndexHandle | null;
      try {
        handle = await this.indexLoader(dir, this.cacheDir, { signal });
      } catch (err) {
        if (slot.loading === entry) slot.loading = undefined;
        if (!signal.aborted)
          this.loadFailed(slot, folder, key, `could not be loaded; ${this.stays(slot)}: ${errText(err)}`);
        return null;
      }
      if (signal.aborted || slot.loading !== entry) {
        await handle?.close();
        return null;
      }
      slot.loading = undefined;
      if (!handle) {
        this.loadFailed(slot, folder, key, `has no readable manifest; ${this.stays(slot)}`);
        return null;
      }
      const old = slot.current;
      const loaded = handle;
      slot.current = { key, handle: loaded };
      slot.loggedFailure = undefined;
      loaded.onDeath((reason) => {
        if (slot.current?.handle === loaded) slot.current = undefined;
        this.log.warn(
          `graph of ${folder}: the index went away (${reason}); it is loaded again on the next query`,
        );
      });
      if (old) {
        const retiring: Promise<void> = old.handle
          .close()
          .catch(() => undefined)
          .finally(() => {
            if (slot.retiring === retiring) slot.retiring = undefined;
          });
        slot.retiring = retiring;
      }
      return loaded;
    })();
    return entry.done;
  }

  private stays(slot: IndexSlot): string {
    return slot.current ? 'the previous graph stays' : 'no graph is served';
  }

  private loadFailed(slot: IndexSlot, folder: string, key: string, what: string): void {
    if (slot.loggedFailure === key) return;
    slot.loggedFailure = key;
    this.log.warn(`graph of ${folder} ${what}`);
  }

  /** acquire + ask. An index that went away under the ask: one more try through acquire (a fresh load). */
  private async ask<T>(scope: GraphScope, req: IndexRequest): Promise<T | undefined> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const h = await this.acquire(scope);
      if (!h) return undefined;
      try {
        return await h.ask<T>(req);
      } catch (err) {
        if (!(err instanceof GraphLoadError)) throw err;
      }
    }
    return undefined;
  }

  /** `aom graph query|path|explain|impact`: answered on this workstation, from the project's index, never by the server. */
  async rpc(
    method: string,
    params: Record<string, unknown>,
    scope: GraphScope | undefined,
  ): Promise<IpcRpcResponse> {
    if (!scope || scope.arm === 'off')
      return { ok: false, error: 'the code graph is not available for this work' };
    const r = await this.ask<IpcRpcResponse>(scope, { op: 'verb', method, params });
    return (
      r ?? {
        ok: false,
        error:
          'the code graph is not available on this workstation yet (it is built where the project vault is kept)',
      }
    );
  }

  /** The "Graph context" section of a shift's instructions (at most 1.5 KB), or null: off, nothing indexed, or nothing known. */
  async briefSection(
    scope: GraphScope | undefined,
    card: { title: string; fields: Record<string, unknown> },
  ): Promise<string | null> {
    if (scope?.arm !== 'on') return null;
    const section = await this.ask<string | null>(scope, {
      op: 'brief',
      input: {
        title: card.title,
        affectedAreas: typeof card.fields.affectedAreas === 'string' ? card.fields.affectedAreas : undefined,
        hints: cardHints(card.fields),
      },
    });
    return section ?? null;
  }
}

/** How many superseded loads a waiting `acquire` follows to the newer one before it settles for what is there. */
const MAX_SUPERSEDED_WAITS = 4;

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export { briefQueryText };
