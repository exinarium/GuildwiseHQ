import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  type DeployExecPayload,
  type DeployExecResult,
  expandTemplate,
  parseRecipe,
  RECIPE_FILE,
  type RecipeEnv,
  type RecipeTemplateVar,
} from '@aom/shared';
import { type Logger, nullLogger } from '../log.ts';
import type { RunnerPaths } from '../paths.ts';
import { stripDeployEnv } from '../policy/deploy-pin.ts';
import { probeHttp, probeTcp } from '../runs/health.ts';
import { signalGroup } from '../runs/proc.ts';
import { redactSecrets, registerSecret } from '../secrets/redact.ts';
import { type Bundle, BundleError, exportBundle, readBundleAtCommit, readBundleFromDir } from './bundle.ts';
import { detachedCheckout } from './checkout.ts';
import type { DeployKeys } from './deploy-keys.ts';
import { OwnScriptError, readOwnScript } from './own-script.ts';

/**
 * Runs an approved deploy (docs/design/ceo-front-door.md 9.5). Everything here is deterministic code: no model, no prompt.
 * Steps: re-check the content hash of what was exported from the vault, resolve the secrets by NAME, prepare a clean
 * checkout, run the script in its own process group with a deadline, then the health check and the smoke script. The log
 * is redacted. Whatever happens is an ANSWER (`outcome`), never an exception: the server never retries a deploy blindly.
 */

export interface DeployVaults {
  exclusive<T>(vaultId: string, fn: (dir: string) => Promise<T>): Promise<T>;
  syncNow(vaultId: string): Promise<unknown>;
}

export interface DeployExecDeps {
  /** R30: the folder of the signed runner release this deploy builds with (verified by the runner before the run). */
  signedReleaseDir?: (p: DeployExecPayload) => string | null;
  paths: RunnerPaths;
  vaults: DeployVaults;
  secrets: {
    valuesFor(
      projectId: string,
      wanted: readonly string[],
    ): { values: Record<string, string>; missing: string[] };
  };
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  send(
    type: 'deploy.progress',
    payload: { runId: string; phase: 'started' | 'health' | 'smoke'; detail?: string },
  ): void;
  log?: Logger;
  now?: () => Date;
  /** Environment the scripts inherit (default: the runner's own, which is the user's). */
  baseEnv?: NodeJS.ProcessEnv;
  /** The user's home directory for `~/` in an env file path (tests point it at a temp folder). */
  home?: string;
  /** This computer's dedicated deploy keys: a target that has one is reached with it (`AOM_DEPLOY_SSH`). */
  keys?: DeployKeys;
  fetchImpl?: typeof fetch;
  /** Tests shorten these. */
  timing?: {
    healthPollMs?: number;
    healthTimeoutSec?: number;
    killGraceMs?: number;
    graceMs?: number;
    timeoutMs?: number;
  };
}

const TAIL = 6000;
const MAX_OUTPUT = 2_000_000;

const refused = (why: string, extra: Partial<DeployExecResult> = {}): DeployExecResult => ({
  outcome: 'refused',
  refused: why,
  logTail: '',
  durationMs: 0,
  summary: `refused: ${why}`,
  ...extra,
});

/** `KEY=value` lines (an optional `export `, optional quotes), as a dotenv file the owner keeps for the script. */
/** The line a deploy script prints for the record. `GUILDWISE-DEPLOY` is the new name; generated scripts still print `AOM-DEPLOY` (see doneFunction in shared). */
export const DEPLOY_LINE = /^(?:AOM|GUILDWISE)-DEPLOY\s+(\{.*\})\s*$/;

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || raw.trim().startsWith('#')) continue;
    let v = m[2] as string;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1] as string] = v;
  }
  return out;
}

const expandHome = (p: string, home: string = homedir()): string =>
  p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : p;

/** How long a script that ran out of time gets after SIGTERM: a script with an http health check may be rolling back. */
export const killGraceSec = (healthKind: string): number => (healthKind === 'http' ? 180 : 10);

export class DeployExecutor {
  private readonly log: Logger;
  private readonly inflight = new Map<string, Promise<DeployExecResult>>();

  constructor(private readonly deps: DeployExecDeps) {
    this.log = deps.log ?? nullLogger;
  }

  /** Deploys running in this process: the runner does not restart into a new version while one is in flight. */
  inFlight(): number {
    return this.inflight.size;
  }

  private dir(runId: string): string {
    return join(this.deps.paths.root, 'deploys', runId);
  }

  /** `deploy.exec`. A command delivered twice (a reconnect) answers once: the second waits for, or reads, the first's result. */
  run(p: DeployExecPayload): Promise<DeployExecResult> {
    const prior = this.inflight.get(p.runId);
    if (prior) return prior;
    const result = join(this.dir(p.runId), 'result.json');
    if (existsSync(result)) {
      try {
        return Promise.resolve(JSON.parse(readFileSync(result, 'utf8')) as DeployExecResult);
      } catch {
        // unreadable: run again would deploy twice, so say so
        return Promise.resolve({
          outcome: 'failed',
          logTail: '',
          durationMs: 0,
          summary: 'this deploy ran before; its result file is unreadable',
        });
      }
    }
    // A marker without a result: an earlier process started this deploy and died with it. The script may have changed things
    // halfway, so it is never run again on a redelivery: the answer is `failed: interrupted` (the Owner decides what next).
    if (existsSync(join(this.dir(p.runId), 'started.json'))) {
      const r: DeployExecResult = {
        outcome: 'failed',
        logTail: '',
        durationMs: 0,
        summary:
          'interrupted: the Guildwise app restarted while this deploy was running; it was not run again',
      };
      try {
        writeFileSync(result, JSON.stringify(r), { mode: 0o600 });
      } catch {
        // the answer still goes to the server
      }
      return Promise.resolve(r);
    }
    const t = this.execute(p)
      .catch(
        (err): DeployExecResult => ({
          outcome: 'failed',
          logTail: '',
          durationMs: 0,
          summary: `the deploy program failed: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            500,
          ),
        }),
      )
      .then((r) => {
        try {
          mkdirSync(this.dir(p.runId), { recursive: true });
          writeFileSync(result, JSON.stringify(r), { mode: 0o600 });
        } catch {
          // the answer still goes to the server
        }
        return r;
      })
      .finally(() => this.inflight.delete(p.runId));
    this.inflight.set(p.runId, t);
    return t;
  }

  /** The recipe bundle as a deploy approval shows it (R18-S): text files, hash. Throws when it cannot be read. */
  async snapshot(p: DeployExecPayload): Promise<{
    hash: string;
    files: Array<{ path: string; content: string }>;
    ownScript?: { path: string; pinned: string; current: string | null };
  }> {
    const b = await this.loadBundle(p);
    const files = b.files.map((f) => ({ path: f.path, content: f.content.toString('utf8') }));
    // the project's own deploy script as it is in the vault now (what the run would check and run), as a pseudo-file
    const recipe = files.find((f) => f.path === RECIPE_FILE);
    const parsed = recipe ? parseRecipe(recipe.content) : null;
    const env = parsed?.ok ? parsed.recipe.environments.find((e) => e.name === p.env) : undefined;
    if (!env?.ownScript) return { hash: b.hash, files };
    const pin = env.ownScript;
    if (p.vault.storage === 'git') await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
    let current: string | null = null;
    try {
      const got = await this.deps.vaults.exclusive(p.vault.vaultId, (dir) =>
        readOwnScript(dir, p.vault, pin.path),
      );
      current = got.sha256;
      files.push({ path: `vault:${pin.path}`, content: got.content.toString('utf8') });
    } catch (err) {
      files.push({
        path: `vault:${pin.path}`,
        content: `(could not be read: ${err instanceof Error ? err.message : String(err)})`,
      });
    }
    return { hash: b.hash, files, ownScript: { path: pin.path, pinned: pin.sha256, current } };
  }

  private async loadBundle(p: DeployExecPayload): Promise<Bundle> {
    const read = () =>
      this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
        if (p.vault.storage === 'local')
          return readBundleFromDir(join(dir, ...p.vault.folder.split('/'), 'delivery'));
        if (!p.vaultCommit) throw new BundleError('no_commit', 'the approval names no vault commit');
        return readBundleAtCommit(dir, p.vault.folder, p.vaultCommit);
      });
    try {
      return await read();
    } catch (err) {
      // The approved commit may be on another workstation's push: pull, then look again once.
      if (err instanceof BundleError && err.code === 'no_commit' && p.vault.storage === 'git') {
        await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
        return read();
      }
      throw err;
    }
  }

  private secretsFor(
    p: DeployExecPayload,
    env: RecipeEnv,
  ): { values: Record<string, string> } | { missing: string } {
    if (env.secrets.length === 0) return { values: {} };
    const stored = this.deps.secrets.valuesFor(p.projectId, env.secrets);
    const values = { ...stored.values };
    const missing = stored.missing.filter((n) => values[n] === undefined);
    if (missing.length && env.envFile) {
      try {
        const file = parseEnvFile(readFileSync(expandHome(env.envFile, this.deps.home), 'utf8'));
        for (const n of missing) if (file[n] !== undefined && file[n] !== '') values[n] = file[n] as string;
      } catch {
        // no env file: the names stay missing
      }
    }
    const still = env.secrets.find((n) => values[n] === undefined);
    if (still) return { missing: still };
    for (const v of Object.values(values)) registerSecret(v);
    return { values };
  }

  private async prepareCheckout(
    p: DeployExecPayload,
    dest: string,
  ): Promise<
    { path: string; commit: string; cleanup: () => Promise<void> } | { refused: string; summary?: string }
  > {
    if (!p.repo) return { refused: 'no_checkout' };
    const c = await detachedCheckout({
      findRepo: (n) => this.deps.findRepo(n),
      remoteUrlNormalized: p.repo.remoteUrlNormalized,
      branch: p.repo.workingBranch,
      commit: p.commit,
      dest,
    });
    if ('refused' in c)
      return c.submodule
        ? { refused: c.refused, summary: `refused: ${c.refused} (${c.submodule})`.slice(0, 300) }
        : { refused: c.refused };
    return c;
  }

  private async execute(p: DeployExecPayload): Promise<DeployExecResult> {
    const t0 = Date.now();
    const now = this.deps.now?.() ?? new Date();
    if (Date.parse(p.expiresAt) < now.getTime()) return refused('expired');
    const work = this.dir(p.runId);
    mkdirSync(work, { recursive: true, mode: 0o700 });

    // 1. what the Owner approved, re-read from the vault and hashed HERE
    let bundle: Bundle;
    try {
      bundle = await this.loadBundle(p);
    } catch (err) {
      if (err instanceof BundleError && err.code === 'no_commit') return refused('commit_unavailable');
      return refused('vault_unavailable', {
        summary: `refused: vault_unavailable (${err instanceof Error ? err.message : String(err)})`.slice(
          0,
          300,
        ),
      });
    }
    if (bundle.hash !== p.hash) return refused('hash_mismatch', { hash: bundle.hash });
    const recipeDir = join(work, 'recipe');
    exportBundle(bundle, recipeDir);
    const file = bundle.files.find((f) => f.path === RECIPE_FILE);
    const parsed = file ? parseRecipe(file.content.toString('utf8')) : null;
    if (!parsed?.ok) return refused('bad_recipe', { hash: bundle.hash });
    const env = parsed.recipe.environments.find((e) => e.name === p.env);
    if (!env) return refused('unknown_env', { hash: bundle.hash });
    if (!env.targets.some((t) => t.toLowerCase() === p.target.name.toLowerCase()))
      return refused('target_not_in_recipe', { hash: bundle.hash });

    // 1b. the project's own deploy script: re-read from the vault and hashed HERE, before anything else happens; the
    // bytes that were hashed are what runs
    let own: { file: string; sha256: string } | undefined;
    if (env.ownScript) {
      const pin = env.ownScript;
      if (p.vault.storage === 'git') await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
      let got: { content: Buffer; sha256: string };
      try {
        got = await this.deps.vaults.exclusive(p.vault.vaultId, (dir) =>
          readOwnScript(dir, p.vault, pin.path),
        );
      } catch (err) {
        const code =
          err instanceof OwnScriptError && err.code === 'missing' ? 'script_missing' : 'script_unreadable';
        return refused(`${code}:${pin.path}`, { hash: bundle.hash });
      }
      if (got.sha256 !== pin.sha256)
        return refused(`script_changed:${pin.path}`, {
          hash: bundle.hash,
          summary: `refused: script changed since approval, approve again (${pin.path})`.slice(0, 300),
        });
      const ownDir = join(work, 'own-script');
      mkdirSync(ownDir, { recursive: true, mode: 0o700 });
      const ownFile = join(ownDir, basename(pin.path));
      writeFileSync(ownFile, got.content, { mode: 0o700 });
      chmodSync(ownFile, 0o700);
      own = { file: ownFile, sha256: got.sha256 };
    }

    // 2. secrets by name (a missing one refuses the run and names it)
    const sec = this.secretsFor(p, env);
    if ('missing' in sec) return refused(`missing_secret:${sec.missing}`, { hash: bundle.hash });

    // 3. a clean checkout of the commit
    let checkout: { path: string; commit: string; cleanup: () => Promise<void> } | undefined;
    if (p.repo) {
      const c = await this.prepareCheckout(p, join(work, 'checkout'));
      if ('refused' in c)
        return refused(c.refused, { hash: bundle.hash, ...(c.summary ? { summary: c.summary } : {}) });
      checkout = c;
    }
    const commit = checkout?.commit ?? p.commit ?? '';
    const vars: Partial<Record<RecipeTemplateVar, string>> = {
      checkout: checkout?.path ?? '',
      commit,
      branch: p.repo?.workingBranch ?? '',
      env: p.env,
      appUrl: p.target.appUrl ?? '',
      target: p.target.name,
      host: p.target.host ?? '',
    };
    try {
      // Before anything is spawned: a restart from here on must not run the script a second time.
      writeFileSync(
        join(work, 'started.json'),
        JSON.stringify({
          runId: p.runId,
          startedAt: (this.deps.now?.() ?? new Date()).toISOString(),
          pid: process.pid,
        }),
        { mode: 0o600 },
      );
      this.deps.send('deploy.progress', { runId: p.runId, phase: 'started' });
      const logFile = join(this.deps.paths.logs, 'deploys', `${p.runId}.log`);
      mkdirSync(join(this.deps.paths.logs, 'deploys'), { recursive: true });
      writeFileSync(
        logFile,
        `# deploy ${p.env} -> ${p.target.name} commit ${commit || '(unknown)'}${p.dryRun ? ' (dry run)' : ''}\n`,
        { mode: 0o600 },
      );
      const out = await this.runScript({
        script: join(recipeDir, env.script),
        args: env.args.map((a) => expandTemplate(a, vars)),
        cwd: checkout?.path ?? recipeDir,
        env: this.scriptEnv(p, env, vars, sec.values, commit, own),
        timeoutSec: env.timeoutSec,
        // a script with an http health check may be rolling back when the time is up: give it time to finish the rollback
        killGraceSec: killGraceSec(env.health.kind),
        logFile,
      });
      const summaryBase = out.timedOut
        ? `the script did not finish within ${env.timeoutSec} s`
        : out.exitCode === 0
          ? 'the script finished'
          : `the script exited with ${out.exitCode}${out.lastAom ? `: ${out.lastAom}` : ''}`.slice(0, 300);
      const done = (
        r: Partial<DeployExecResult> & { outcome: DeployExecResult['outcome'] },
      ): DeployExecResult => ({
        logTail: out.tail,
        durationMs: Date.now() - t0,
        exitCode: out.exitCode,
        hash: bundle.hash,
        deployedCommit: out.deployed?.commit ?? (commit || null),
        ...(out.deployed ? { deployed: out.deployed } : {}),
        summary: summaryBase,
        ...r,
      });
      if (out.timedOut || out.exitCode !== 0) return done({ outcome: 'failed', health: null, smoke: null });
      if (p.dryRun)
        return done({
          outcome: 'succeeded',
          summary: 'dry run: the script checked its inputs and changed nothing',
          health: null,
          smoke: null,
        });
      // 4. health, then the smoke script
      this.deps.send('deploy.progress', { runId: p.runId, phase: 'health' });
      const health = await this.checkHealth(env, vars, out.output, p.target.host);
      if (!health.ok)
        return done({
          outcome: 'failed',
          health,
          smoke: null,
          summary: `health check failed: ${health.detail ?? ''}`.slice(0, 300),
        });
      let smoke: { ok: boolean; detail?: string } | null = null;
      if (env.smoke) {
        this.deps.send('deploy.progress', { runId: p.runId, phase: 'smoke' });
        const s = await this.runScript({
          script: join(recipeDir, env.smoke),
          args: [],
          cwd: checkout?.path ?? recipeDir,
          env: this.scriptEnv(p, env, vars, sec.values, commit, own),
          timeoutSec: Math.min(env.timeoutSec, 900),
          logFile,
        });
        smoke = {
          ok: !s.timedOut && s.exitCode === 0,
          ...(s.exitCode === 0 ? {} : { detail: s.timedOut ? 'timed out' : `exit ${s.exitCode}` }),
        };
        if (!smoke.ok)
          return done({
            outcome: 'failed',
            health,
            smoke,
            logTail: s.tail || out.tail,
            summary: `smoke check failed (${smoke.detail})`,
          });
      }
      return done({
        outcome: 'succeeded',
        health,
        smoke,
        summary: out.deployed?.version ? `deployed ${out.deployed.version}` : 'deployed',
      });
    } finally {
      await checkout?.cleanup().catch(() => undefined);
    }
  }

  private scriptEnv(
    p: DeployExecPayload,
    env: RecipeEnv,
    vars: Partial<Record<RecipeTemplateVar, string>>,
    secrets: Record<string, string>,
    commit: string,
    ownScript?: { file: string; sha256: string },
  ): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = {};
    // The user's own environment, minus the runner's own settings (a script gets no runner credentials).
    const own = this.deps.baseEnv ?? process.env;
    for (const [k, v] of Object.entries(own)) if (v !== undefined && !k.startsWith('AOM_')) base[k] = v;
    // R18-S: loader and interpreter variables are removed from every deploy env (pinned or not), after the secrets
    // (a secret may not be named NODE_OPTIONS either), and PATH is the runner's own.
    return stripDeployEnv(
      {
        ...base,
        AOM_DEPLOY_COMMIT: commit,
        AOM_DEPLOY_CHECKOUT: vars.checkout ?? '',
        AOM_DEPLOY_ENV: p.env,
        AOM_DEPLOY_PROJECT_ID: p.projectId,
        AOM_DEPLOY_TARGET: p.target.name,
        AOM_DEPLOY_HOST: p.target.host ?? '',
        ...(this.deps.keys?.deploySsh(p.target.id, p.target.host)
          ? { AOM_DEPLOY_SSH: this.deps.keys.deploySsh(p.target.id, p.target.host) as string }
          : {}),
        AOM_DEPLOY_APP_URL: p.target.appUrl ?? '',
        AOM_DEPLOY_DRY_RUN: p.dryRun ? '1' : '0',
        ...(env.envFile ? { AOM_DEPLOY_ENV_FILE: expandHome(env.envFile, this.deps.home) } : {}),
        ...secrets,
        // the verified copy of the own deploy script (after the secrets, so no secret can point it elsewhere)
        ...(ownScript
          ? { AOM_DEPLOY_OWN_SCRIPT: ownScript.file, AOM_DEPLOY_OWN_SCRIPT_SHA256: ownScript.sha256 }
          : {}),
        // R30: a target that requires a signed runner builds the image in own-key mode with the target's key (after the
        // secrets, so no secret can name another key)
        ...(p.signing
          ? {
              RUNNER_RELEASE: 'own-key',
              AOM_RUNNER_RELEASE_PUBKEY: p.signing.publicKey,
              AOM_DEPLOY_RUNNER_RELEASE_DIR: this.deps.signedReleaseDir?.(p) ?? '',
            }
          : {}),
      },
      own.PATH ?? own.Path,
    );
  }

  private runScript(o: {
    script: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutSec: number;
    killGraceSec?: number;
    logFile: string;
  }): Promise<{
    exitCode: number | null;
    timedOut: boolean;
    tail: string;
    output: string;
    /** The last `AOM: ` line the script printed (redacted), the reason it gave for stopping. */
    lastAom?: string;
    deployed?: NonNullable<DeployExecResult['deployed']>;
  }> {
    return new Promise((resolve) => {
      let output = '';
      let lastAom = '';
      let tail = '';
      let deployed: NonNullable<DeployExecResult['deployed']> | undefined;
      let timedOut = false;
      let buf = '';
      const child = spawn(o.script, o.args, {
        cwd: o.cwd,
        env: o.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const line = (raw: string): void => {
        const text = redactSecrets(raw);
        if (text.startsWith('AOM: ')) lastAom = text.slice(5).trim();
        const m = DEPLOY_LINE.exec(text);
        if (m) {
          try {
            const j = JSON.parse(m[1] as string) as Record<string, unknown>;
            deployed = {
              ...(typeof j.commit === 'string' ? { commit: j.commit.slice(0, 64) } : {}),
              ...(typeof j.url === 'string' ? { url: j.url.slice(0, 500) } : {}),
              ...(typeof j.version === 'string' ? { version: j.version.slice(0, 80) } : {}),
            };
          } catch {
            // not json: just a line
          }
        }
        if (output.length < MAX_OUTPUT) output += `${text}\n`;
        tail = `${tail}${text}\n`.slice(-TAIL);
        try {
          appendFileSync(o.logFile, `${text}\n`);
        } catch {
          // the log is best effort
        }
      };
      const feed = (chunk: Buffer): void => {
        buf += chunk.toString('utf8');
        let i = buf.indexOf('\n');
        while (i >= 0) {
          line(buf.slice(0, i).replace(/\r$/, ''));
          buf = buf.slice(i + 1);
          i = buf.indexOf('\n');
        }
        if (buf.length > 64_000) {
          line(buf);
          buf = '';
        }
      };
      child.stdout?.on('data', feed);
      child.stderr?.on('data', feed);
      const killer = setTimeout(
        () => {
          timedOut = true;
          if (child.pid) signalGroup(child.pid, 'SIGTERM');
          setTimeout(
            () => child.pid && signalGroup(child.pid, 'SIGKILL'),
            this.deps.timing?.killGraceMs ?? (o.killGraceSec ?? 10) * 1000,
          ).unref?.();
        },
        this.deps.timing?.timeoutMs ?? o.timeoutSec * 1000,
      );
      const end = (exitCode: number | null): void => {
        clearTimeout(killer);
        if (buf) line(buf);
        buf = '';
        resolve({
          exitCode,
          timedOut,
          tail,
          output,
          ...(lastAom ? { lastAom } : {}),
          ...(deployed ? { deployed } : {}),
        });
      };
      child.once('error', (err) => {
        line(`could not start ${o.script}: ${err.message}`);
        end(127);
      });
      child.once('close', (code) => end(code));
    });
  }

  private async checkHealth(
    env: RecipeEnv,
    vars: Partial<Record<RecipeTemplateVar, string>>,
    output: string,
    host: string | null,
  ): Promise<{ ok: boolean; detail?: string }> {
    const h = env.health;
    const poll = this.deps.timing?.healthPollMs ?? 2000;
    const budgetMs = (this.deps.timing?.healthTimeoutSec ?? 120) * 1000;
    if (h.kind === 'none') {
      await new Promise((r) => setTimeout(r, this.deps.timing?.graceMs ?? Math.min(h.graceSec, 300) * 1000));
      return { ok: true };
    }
    if (h.kind === 'log') {
      let re: RegExp;
      try {
        re = new RegExp(h.regex, 'm');
      } catch {
        return { ok: false, detail: 'the log health pattern is not a valid regular expression' };
      }
      return re.test(output) ? { ok: true } : { ok: false, detail: `the output never showed ${h.regex}` };
    }
    const deadline = Date.now() + budgetMs;
    let last: { ok: boolean; detail?: string } = { ok: false };
    for (;;) {
      last =
        h.kind === 'http'
          ? await probeHttp(expandTemplate(h.url, vars), h.expect, this.deps.fetchImpl)
          : await probeTcp(h.port as number, host && host !== 'localhost' ? host : '127.0.0.1');
      if (last.ok || Date.now() >= deadline) return last;
      await new Promise((r) => setTimeout(r, poll));
    }
  }
}
