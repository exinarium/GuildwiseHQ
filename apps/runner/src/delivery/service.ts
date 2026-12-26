import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  type BundleEntry,
  bundleHash,
  CI_FILE_PATH,
  type CiInspectPayload,
  type CiInspectResult,
  type CiWritePayload,
  type CiWriteResult,
  ciFileHash,
  ciFilePath,
  DELIVERY_DIR,
  DeployProbeParamsSchema,
  type DeployScriptsPayload,
  type DeployScriptsResult,
  findSecret,
  type IpcRpcResponse,
  isCiPath,
  isSafeVaultPath,
  looksLikeSecret,
  type MaintenanceResult,
  ownScriptLint,
  parseCiDefinition,
  parseRecipe,
  RECIPE_FILE,
  RECIPE_FILE_MAX_TEXT,
  RECIPE_FILES_MAX_TOTAL,
  type Recipe,
  type RecipeFilesPayload,
  type RecipeFilesResult,
  type RecipeFileText,
  type RecipeInspectPayload,
  type RecipeInspectResult,
  type RecipeWritePayload,
  type RecipeWriteResult,
} from '@aom/shared';
import { type Logger, nullLogger } from '../log.ts';
import type { MaintenanceScope } from '../maintenance/deps.ts';
import { MAINTENANCE_WORDS } from '../policy/maintenance.ts';
import type { DeliveryFile } from '../vaults/delivery.ts';
import {
  type Bundle,
  BundleError,
  headCommit,
  inspectBundle,
  isText,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  readBundleAtCommit,
  readBundleFromDir,
  readCiAtCommit,
  readCiFromDir,
} from './bundle.ts';
import type { DeployKeys } from './deploy-keys.ts';
import { listVaultScripts, OwnScriptError, readOwnScript } from './own-script.ts';
import { runDeployProbe } from './probe.ts';

export interface DeliveryVaults {
  exclusive<T>(vaultId: string, fn: (dir: string) => Promise<T>): Promise<T>;
  /** Pull a git vault now (the own deploy script picker and check read the freshest committed copy). */
  syncNow?(vaultId: string): Promise<unknown>;
  saveDelivery(cmd: { vaultId: string; folder: string; files: DeliveryFile[]; message: string }): Promise<{
    changed: boolean;
    committed: boolean;
    commit: string | null;
    pushed: boolean;
    paused: boolean;
  }>;
  saveCiFile(cmd: {
    vaultId: string;
    folder: string;
    path: string;
    content: string | null;
    message: string;
  }): Promise<{
    changed: boolean;
    committed: boolean;
    commit: string | null;
    pushed: boolean;
    paused: boolean;
  }>;
}

/** `recipe.inspect` and `aom recipe save` (docs/design/ceo-front-door.md 9.4 and 10): the workstation reads and writes the vault. */
export class DeliveryService {
  private readonly log: Logger;
  constructor(
    private readonly deps: {
      vaults: DeliveryVaults;
      rpc: (shiftId: string, method: string, params: Record<string, unknown>) => Promise<IpcRpcResponse>;
      keys?: DeployKeys;
      log?: Logger;
    },
  ) {
    this.log = deps.log ?? nullLogger;
  }

  /** What `<folder>/delivery/` of the project vault holds, with its content hash. Never throws: a failure is an answer. */
  async inspect(p: RecipeInspectPayload): Promise<RecipeInspectResult> {
    try {
      return await this.deps.vaults
        .exclusive(p.vault.vaultId, async (dir) => {
          if (p.vault.storage === 'local')
            return inspectBundle(
              readBundleFromDir(join(dir, ...p.vault.folder.split('/'), DELIVERY_DIR)),
              null,
            );
          const commit = p.commit ?? (await headCommit(dir));
          if (!commit)
            return inspectBundle({ files: [], hash: readBundleFromDir(join(dir, '.aom-none')).hash }, null);
          return inspectBundle(await readBundleAtCommit(dir, p.vault.folder, commit), commit);
        })
        .then((r) => this.withOwnScriptLint(p, r));
    } catch (err) {
      this.log.warn(`recipe.inspect failed: ${err instanceof Error ? err.message : String(err)}`);
      return {
        ok: false,
        error: (err instanceof BundleError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err)
        ).slice(0, 400),
      };
    }
  }

  /** Adds the own-script lint (missing, changed, no `#!`, a secret) for each environment that pins a vault script. */
  private async withOwnScriptLint(
    p: RecipeInspectPayload,
    r: RecipeInspectResult,
  ): Promise<RecipeInspectResult> {
    if (!r.ok || !r.recipe) return r;
    const recipe = r.recipe as Recipe;
    const paths = [...new Set(recipe.environments.flatMap((e) => (e.ownScript ? [e.ownScript.path] : [])))];
    if (!paths.length) return r;
    const scripts = await this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
      const out: NonNullable<Parameters<typeof ownScriptLint>[1]> = [];
      for (const path of paths) {
        try {
          const f = await readOwnScript(dir, p.vault, path, r.vaultCommit ?? 'HEAD');
          const text = f.content.toString('utf8');
          out.push({
            path,
            sha256: f.sha256,
            shebang: text.startsWith('#!'),
            secret: findSecret(text),
          });
        } catch {
          out.push({ path, sha256: null });
        }
      }
      return out;
    });
    return { ...r, lint: [...r.lint, ...ownScriptLint(recipe, scripts)].slice(0, 100) };
  }

  /**
   * `deploy.scripts` (read-only): the vault's script files for the own deploy script picker, and with `path` that file
   * with its content. A git vault is pulled first (best effort; on failure the last copy is listed). Never throws.
   */
  async scripts(p: DeployScriptsPayload): Promise<DeployScriptsResult> {
    try {
      if (p.vault.storage === 'git' && this.deps.vaults.syncNow)
        await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
      return await this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
        const vaultCommit = p.vault.storage === 'git' ? await headCommit(dir) : null;
        const files = await listVaultScripts(dir, p.vault);
        if (!p.path) return { ok: true as const, vaultCommit, files };
        try {
          const f = await readOwnScript(dir, p.vault, p.path);
          const text = f.content.toString('utf8');
          return {
            ok: true as const,
            vaultCommit,
            files,
            file: { path: p.path, sha256: f.sha256, ...(findSecret(text) ? {} : { content: text }) },
          };
        } catch (err) {
          return {
            ok: true as const,
            vaultCommit,
            files,
            fileError: (err instanceof OwnScriptError ? err.message : 'could not read the file').slice(
              0,
              300,
            ),
          };
        }
      });
    } catch (err) {
      this.log.warn(`deploy.scripts failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 400) };
    }
  }

  /**
   * `recipe.files` (read-only): every file of `<folder>/delivery/` with its text, for review before approval. A git vault is
   * read at `p.commit` (default HEAD; an unknown commit is pulled once), a local vault as the folder is. A file the secret scan
   * flags, a binary file and a file over the size limits are listed without their content. Never throws.
   */
  async files(p: RecipeFilesPayload): Promise<RecipeFilesResult> {
    const read = () =>
      this.deps.vaults.exclusive(
        p.vault.vaultId,
        async (dir): Promise<{ bundle: Bundle; commit: string | null }> => {
          if (p.vault.storage === 'local')
            return {
              bundle: readBundleFromDir(join(dir, ...p.vault.folder.split('/'), DELIVERY_DIR)),
              commit: null,
            };
          const commit = p.commit ?? (await headCommit(dir));
          if (!commit) return { bundle: readBundleFromDir(join(dir, '.aom-none')), commit: null };
          return { bundle: await readBundleAtCommit(dir, p.vault.folder, commit), commit };
        },
      );
    try {
      let got: { bundle: Bundle; commit: string | null };
      try {
        got = await read();
      } catch (err) {
        if (!(err instanceof BundleError && err.code === 'no_commit' && this.deps.vaults.syncNow)) throw err;
        await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
        got = await read();
      }
      return { ok: true, vaultCommit: got.commit, hash: got.bundle.hash, files: recipeFileTexts(got.bundle) };
    } catch (err) {
      this.log.warn(`recipe.files failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 400) };
    }
  }

  /** Refuses a recipe that pins an own script whose vault file no longer has the picked hash (null: fine). */
  private async ownScriptWriteProblem(p: RecipeWritePayload): Promise<string | null> {
    const recipeFile = p.files.find((f) => f.path === RECIPE_FILE);
    if (!recipeFile) return null;
    const parsed = parseRecipe(recipeFile.content);
    if (!parsed.ok) return null;
    const pins = parsed.recipe.environments.flatMap((e) => (e.ownScript ? [e.ownScript] : []));
    if (!pins.length) return null;
    if (p.vault.storage === 'git' && this.deps.vaults.syncNow)
      await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined);
    return this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
      for (const pin of pins) {
        let sha: string | null = null;
        try {
          sha = (await readOwnScript(dir, p.vault, pin.path)).sha256;
        } catch {
          return `the deploy script ${pin.path} is not in the project vault: pick it again`;
        }
        if (sha !== pin.sha256) return `${pin.path} changed since you picked it: pick it again`;
      }
      return null;
    });
  }

  /**
   * `recipe.write` (guided deploy setup): replaces `<folder>/delivery/` with the generated files (and the `keep` files of the
   * current folder) in one commit and reports what is there now. Refuses a path outside `delivery/`, a file the secret scan
   * flags, files that do not hash to what the preview showed, and a kept file that is not there. Never throws.
   */
  async write(p: RecipeWritePayload): Promise<RecipeWriteResult> {
    const fail = (error: string): RecipeWriteResult => ({ ok: false, error: error.slice(0, 480) });
    try {
      const seen = new Set<string>();
      const entries: BundleEntry[] = [];
      let total = 0;
      for (const f of p.files) {
        if (
          f.path.startsWith('/') ||
          f.path.includes('\\') ||
          f.path.split('/').some((x) => x === '' || x === '.' || x === '..')
        )
          return fail(`refusing the path ${f.path}: files go inside delivery/`);
        if (!isSafeVaultPath(`${p.vault.folder}/${DELIVERY_DIR}/${f.path}`))
          return fail(`refusing the path ${f.path}`);
        if (isCiPath(f.path))
          return fail(`refusing the path ${f.path}: CI checks are edited on the Environments page`);
        if (seen.has(f.path)) return fail(`${f.path} is listed twice`);
        seen.add(f.path);
        const secret = findSecret(f.content);
        if (secret)
          return fail(`${f.path} contains ${secret}: a recipe names its secrets and never holds them`);
        total += Buffer.byteLength(f.content);
        entries.push({
          path: f.path,
          mode: f.mode,
          sha256: createHash('sha256').update(f.content).digest('hex'),
        });
      }
      if (total > MAX_BUNDLE_BYTES) return fail('the generated files are too big');
      if (bundleHash(entries) !== p.expectedHash)
        return fail('the files do not match what you previewed: preview again');
      const ownProblem = await this.ownScriptWriteProblem(p);
      if (ownProblem) return fail(ownProblem);
      const files: DeliveryFile[] = p.files.map((f) => ({
        path: f.path,
        mode: f.mode,
        content: Buffer.from(f.content, 'utf8'),
      }));
      // files of the current folder that stay as they are (hand-written scripts)
      if (p.keep.length) {
        const current = await this.deps.vaults.exclusive(p.vault.vaultId, async (dir) =>
          p.vault.storage === 'local'
            ? readBundleFromDir(join(dir, ...p.vault.folder.split('/'), DELIVERY_DIR))
            : readBundleAtCommit(dir, p.vault.folder, (await headCommit(dir)) ?? 'HEAD'),
        );
        for (const k of p.keep) {
          if (isCiPath(k)) return fail(`refusing to keep ${k}: CI checks are not part of the recipe`);
          if (seen.has(k)) continue;
          const found = current.files.find((f) => f.path === k);
          if (!found)
            return fail(
              `the hand-written script ${k} is not in delivery/ any more: switch that environment back to guided`,
            );
          files.push({ path: found.path, mode: found.mode, content: found.content });
          seen.add(k);
        }
      }
      const saved = await this.deps.vaults.saveDelivery({
        vaultId: p.vault.vaultId,
        folder: p.vault.folder,
        files,
        message: p.commitMessage,
      });
      const inspected = await this.inspect({
        projectId: p.projectId,
        vault: p.vault,
        ...(saved.commit ? { commit: saved.commit } : {}),
      });
      return {
        ok: true,
        committed: saved.committed,
        pushed: saved.pushed,
        vaultCommit: saved.commit,
        inspected,
      };
    } catch (err) {
      this.log.warn(`recipe.write failed: ${err instanceof Error ? err.message : String(err)}`);
      return fail(
        `could not write the recipe into the vault: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** `ci.inspect`: the CI checks files `<folder>/delivery/ci/*.yml` with their sha256 and parsed definition. Never throws. */
  async ciInspect(p: CiInspectPayload): Promise<CiInspectResult> {
    try {
      return await this.deps.vaults.exclusive(p.vault.vaultId, async (dir) => {
        if (p.vault.storage === 'local')
          return readCiFromDir(join(dir, ...p.vault.folder.split('/'), DELIVERY_DIR));
        const commit = p.commit ?? (await headCommit(dir));
        if (!commit) return { ok: true, vaultCommit: null, files: [] };
        return readCiAtCommit(dir, p.vault.folder, commit);
      });
    } catch (err) {
      this.log.warn(`ci.inspect failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 400) };
    }
  }

  /**
   * `ci.write`: writes (or removes) exactly one CI checks file. Refuses another path, a literal secret, content that is not a
   * valid CI definition for this repository, and content that does not hash to what the server sent. Never throws.
   */
  async ciWrite(p: CiWritePayload): Promise<CiWriteResult> {
    const fail = (error: string): CiWriteResult => ({ ok: false, error: error.slice(0, 480) });
    try {
      if (!CI_FILE_PATH.test(p.path) || !isSafeVaultPath(`${p.vault.folder}/${DELIVERY_DIR}/${p.path}`))
        return fail(`refusing the path ${p.path}: CI checks live in delivery/ci/<name>.yml`);
      if (p.path !== ciFilePath(p.repo)) return fail(`${p.path} is not the CI checks file of ${p.repo}`);
      if (p.content !== null) {
        const secret = findSecret(p.content);
        if (secret)
          return fail(`${p.path} contains ${secret}: CI checks name their secrets and never hold them`);
        const parsed = parseCiDefinition(p.content);
        if (!parsed.ok) return fail(`${p.path} is not valid CI checks: ${parsed.error}`);
        if (parsed.definition.repo !== p.repo)
          return fail(`${p.path} says it is for ${parsed.definition.repo}, not ${p.repo}`);
        if (ciFileHash(p.content) !== p.expectedSha256)
          return fail('the CI checks do not match what was saved: save again');
      } else if (p.expectedSha256 !== null) return fail('a removal carries no hash');
      const saved = await this.deps.vaults.saveCiFile({
        vaultId: p.vault.vaultId,
        folder: p.vault.folder,
        path: p.path,
        content: p.content,
        message: p.commitMessage,
      });
      const inspected = await this.ciInspect({
        projectId: p.projectId,
        vault: p.vault,
        ...(saved.commit ? { commit: saved.commit } : {}),
      });
      return {
        ok: true,
        committed: saved.committed,
        pushed: saved.pushed,
        vaultCommit: saved.commit,
        inspected,
      };
    } catch (err) {
      this.log.warn(`ci.write failed: ${err instanceof Error ? err.message : String(err)}`);
      return fail(
        `could not write the CI checks into the vault: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** `aom deploy probe` (DevOps in a scan): the same fixed probe, answered here and returned as JSON. */
  async probeFor(
    params: Record<string, unknown>,
    shiftId?: string,
    targets: Array<{ name: string; host: string | null }> = [],
  ): Promise<IpcRpcResponse> {
    const p = DeployProbeParamsSchema.safeParse(params);
    if (!p.success)
      return {
        ok: false,
        error:
          'usage: aom deploy probe --local | --ssh-hosts | --target <name> [--compose-file F] [--dir D] [--url U]',
      };
    const v = p.data;
    // A scan may look at its project's own servers only, never at any alias that happens to be in ~/.ssh/config.
    if (v.target) {
      const t = targets.find((x) => x.name.toLowerCase() === v.target?.toLowerCase());
      if (!t) return { ok: false, error: `there is no deploy target called ${v.target} in this project` };
      if (!t.host) return { ok: false, error: `${t.name} runs on a computer, not on a server: use --local` };
      v.host = t.host;
    } else if (v.host && !targets.some((t) => t.host === v.host)) {
      return {
        ok: false,
        error: `${v.host} is not the server of one of this project's deploy targets: use --target <name>`,
      };
    }
    const scope = v.host ? 'ssh_target' : v.sshHosts ? 'ssh_hosts' : 'local';
    const r = await runDeployProbe(
      {
        projectId: '00000000-0000-4000-8000-000000000000',
        scope,
        ...(v.host ? { host: v.host } : {}),
        hints: {
          ...(v.composeFile ? { composeFiles: v.composeFile } : {}),
          ...(v.dir ? { dirs: v.dir } : {}),
          ...(v.url ? { urls: v.url } : {}),
        },
      },
      this.deps.keys ? { keys: this.deps.keys } : {},
    );
    // The server keeps what the scan saw (the wizard shows the same facts); a failure to tell it changes nothing for DevOps.
    if (shiftId)
      void this.deps
        .rpc(shiftId, 'deploy.probe.record', { scope, ...(v.host ? { host: v.host } : {}), result: r })
        .catch(() => undefined);
    return { ok: true, result: r };
  }

  /** Reads a scratch folder into files, refusing symlinks, secrets and oversize. */
  private readScratch(dir: string, maintenance = false): { files: DeliveryFile[] } | { error: string } {
    if (!isAbsolute(dir)) return { error: '--dir must be an absolute path' };
    let root: string;
    try {
      root = realpathSync(dir);
    } catch {
      return { error: `${dir} does not exist` };
    }
    const files: DeliveryFile[] = [];
    let total = 0;
    let problem: string | null = null;
    const walk = (abs: string, rel: string): void => {
      for (const name of readdirSync(abs).sort()) {
        if (name === '.git' || problem) continue;
        const p = join(abs, name);
        const r = rel ? `${rel}/${name}` : name;
        if (isCiPath(r)) {
          problem = `${r}: CI checks are edited on the Environments page, not saved with the recipe`;
          return;
        }
        if (maintenance && maintenanceNameProblem(name)) {
          problem = `${r}: agent settings and secret files are never written into a vault`;
          return;
        }
        const st = lstatSync(p);
        if (st.isSymbolicLink()) {
          problem = `${r} is a symlink: a recipe holds plain files only`;
          return;
        }
        if (st.isDirectory()) walk(p, r);
        else if (st.isFile()) {
          const content = readFileSync(p);
          total += content.length;
          if (files.length >= MAX_BUNDLE_FILES || total > MAX_BUNDLE_BYTES) {
            problem = 'the recipe folder is too big';
            return;
          }
          if (!content.subarray(0, 4096).includes(0)) {
            const secret = findSecret(content.toString('utf8'));
            if (secret) {
              problem = `${r} contains ${secret}: a recipe names its secrets and never holds them (set the value on the workstation)`;
              return;
            }
          }
          files.push({ path: r, mode: st.mode & 0o111 ? '755' : '644', content });
        }
      }
    };
    walk(root, '');
    if (problem) return { error: problem };
    if (!files.some((f) => f.path === RECIPE_FILE)) return { error: `the folder has no ${RECIPE_FILE}` };
    return { files };
  }

  /**
   * `aom recipe save --dir <scratch> --project KEY` from DevOps: the server names the project vault, the workstation writes
   * the files into `<folder>/delivery/` (a git vault: one commit, pushed), then reads the result back and reports its hash.
   */
  async save(
    shiftId: string,
    params: Record<string, unknown>,
    maintenance?: MaintenanceScope,
  ): Promise<IpcRpcResponse> {
    if (!maintenance) return this.saveRecipe(shiftId, params);
    const project = String(params.project ?? '')
      .trim()
      .toUpperCase();
    const facts: { path: string; size?: number; files?: number; vaultCommit?: string } = {
      path: 'delivery/',
    };
    const r = await this.saveRecipe(shiftId, params, maintenance, facts);
    const result: MaintenanceResult = !r.ok
      ? facts.size === undefined
        ? 'refused'
        : 'failed'
      : (r.result as { paused?: boolean }).paused
        ? 'paused'
        : (r.result as { committed?: boolean }).committed === false
          ? 'unchanged'
          : 'written';
    if (project)
      maintenance.log(
        `Maintenance permission: delivery files of ${project} (${facts.path}${
          facts.files !== undefined ? `, ${facts.files} files, ${facts.size ?? 0} bytes` : ''
        }): ${result}${!r.ok ? ` (${r.error})` : ''}`,
        {
          action: 'delivery.file.write',
          target: `delivery ${project}`.slice(0, 200),
          path: facts.path.slice(0, 400),
          ...(facts.size !== undefined ? { size: facts.size } : {}),
          ...(facts.files !== undefined ? { files: facts.files } : {}),
          result,
          ...(facts.vaultCommit ? { vaultCommit: facts.vaultCommit.slice(0, 64) } : {}),
        },
      );
    return r;
  }

  private async saveRecipe(
    shiftId: string,
    params: Record<string, unknown>,
    maintenance?: MaintenanceScope,
    facts?: { path: string; size?: number; files?: number; vaultCommit?: string },
  ): Promise<IpcRpcResponse> {
    const project = String(params.project ?? '').trim();
    const dir = String(params.dir ?? '').trim();
    if (!project || !dir)
      return { ok: false, error: 'usage: aom recipe save --dir <scratch folder> --project KEY' };
    const flag = maintenance ? { maintenance: true } : {};
    const begin = await this.deps.rpc(shiftId, 'recipe.save', { phase: 'begin', project, ...flag });
    if (!begin.ok) return begin;
    const info = begin.result as { vault: { vaultId: string; storage: 'git' | 'local'; folder: string } };
    if (facts) facts.path = `${info.vault.folder}/${DELIVERY_DIR}/`;
    const read = this.readScratch(dir, !!maintenance);
    if ('error' in read) return { ok: false, error: read.error };
    if (maintenance) {
      // switching the permission off stops the write before anything is saved
      const refused = maintenance.refusal();
      if (refused) return { ok: false, error: `${MAINTENANCE_WORDS.refusedDelivery} (${refused})` };
    }
    if (facts) {
      facts.files = read.files.length;
      facts.size = read.files.reduce((n, f) => n + f.content.length, 0);
    }
    let saved: Awaited<ReturnType<DeliveryVaults['saveDelivery']>>;
    try {
      saved = await this.deps.vaults.saveDelivery({
        vaultId: info.vault.vaultId,
        folder: info.vault.folder,
        files: read.files,
        message: `delivery recipe for ${project.toUpperCase()} (saved by DevOps)`,
      });
    } catch (err) {
      return {
        ok: false,
        error:
          `could not write the recipe into the vault: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            400,
          ),
      };
    }
    const inspected = await this.inspect({
      projectId: String((begin.result as { projectId?: string }).projectId ?? ''),
      vault: info.vault,
      ...(saved.commit ? { commit: saved.commit } : {}),
    } as RecipeInspectPayload);
    if (facts && saved.commit) facts.vaultCommit = saved.commit;
    const done = await this.deps.rpc(shiftId, 'recipe.save', { phase: 'done', project, inspected, ...flag });
    if (!done.ok) return done;
    return {
      ok: true,
      result: {
        ...(done.result as Record<string, unknown>),
        committed: saved.committed,
        pushed: saved.pushed,
        vaultCommit: saved.commit,
        ...(maintenance ? { paused: saved.paused === true } : {}),
        message: saved.paused
          ? 'Saved in the vault clone, but syncing is paused by a conflict: the recipe is not pushed yet.'
          : 'Saved into the project vault. The Owner approves this exact version with a button.',
      },
    };
  }
}

/** The files of a bundle as `recipe.files` sends them: `recipe.yaml` first, then by path; text only when it is safe to show. */
export function recipeFileTexts(bundle: Bundle): RecipeFileText[] {
  const ordered = [...bundle.files].sort((a, b) =>
    a.path === RECIPE_FILE ? -1 : b.path === RECIPE_FILE ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  let total = 0;
  return ordered.map((f) => {
    const base = { path: f.path, mode: f.mode, sha256: f.sha256, size: f.content.length };
    if (!isText(f.content)) return { ...base, omitted: 'binary' as const };
    const text = f.content.toString('utf8');
    if (findSecret(text)) return { ...base, omitted: 'secret' as const };
    if (text.length > RECIPE_FILE_MAX_TEXT) return { ...base, omitted: 'too_big' as const };
    if (total + text.length > RECIPE_FILES_MAX_TOTAL) return { ...base, omitted: 'total_limit' as const };
    total += text.length;
    return { ...base, content: text };
  });
}

/** Under the maintenance permission a recipe never carries agent settings or a secret-like file. */
function maintenanceNameProblem(name: string): boolean {
  const n = name.toLowerCase();
  return n === '.claude' || n === '.mcp.json' || /^\.env/.test(n) || looksLikeSecret(name);
}
