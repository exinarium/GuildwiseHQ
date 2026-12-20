import { z } from 'zod';
import { VaultFolderSchema } from '../safe.ts';
import { VaultScriptPathSchema } from './own-script.ts';
import { SECRET_NAME } from './recipe.ts';

/**
 * The wire between the server and a workstation for delivery recipes (docs/design/ceo-front-door.md sections 9.4 and 9.5):
 * durable commands `recipe.inspect`, `deploy.exec` and `deploy.secret.set`. Results travel in `command.result`; a refusal
 * or a failed deploy is an ANSWER (`ok:true`, `outcome` says which), never a blind retry of a deploy.
 */

/** Announced in `hello.capabilities` by a runner that can inspect recipes and run `deploy.exec`. */
export const DELIVERY_CAPABILITY = 'delivery:1';

/** Announced by a runner that answers `repo.commit.probe` (the tip of a working branch, or "is this commit in the clone"). */
export const DEPLOY_COMMIT_PROBE_CAPABILITY = 'deploy-commit-probe:1';
/** The commit probe also answers the submodule commits a commit pins. */
export const DEPLOY_COMMIT_PROBE_SUBMODULES_CAPABILITY = 'deploy-commit-probe:2';

export const DeployVaultRefSchema = z.object({
  vaultId: z.string().min(1).max(64),
  storage: z.enum(['git', 'local']),
  /** The project's folder in the vault: recipes live in `<folder>/delivery/`. */
  folder: VaultFolderSchema,
});
export type DeployVaultRef = z.infer<typeof DeployVaultRefSchema>;

export const RecipeFileInfoSchema = z.object({
  path: z.string().max(300),
  mode: z.enum(['755', '644']),
  sha256: z.string().length(64),
  /** What kind of secret the file seems to hold (never the secret). */
  secret: z.string().max(80).nullable().optional(),
});
export type RecipeFileInfo = z.infer<typeof RecipeFileInfoSchema>;

export const RecipeInspectPayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  /** Inspect the vault at this commit (default: the clone's HEAD; a local vault has no commits). */
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
});
export type RecipeInspectPayload = z.infer<typeof RecipeInspectPayloadSchema>;

export const RecipeInspectResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    present: z.boolean(),
    vaultCommit: z.string().nullable(),
    hash: z.string().length(64),
    files: z.array(RecipeFileInfoSchema).max(500),
    /** The parsed, normalized recipe (no secret values exist in it); null when absent or unreadable. */
    recipe: z.unknown().nullable(),
    parseError: z.string().max(1000).optional(),
    /** The runner's own findings: secrets, a missing or non-executable script. The server adds the checks it can make. */
    lint: z.array(z.unknown()).max(100),
    /** `delivery/setup.json` when the bundle has a valid one (the guided setup): the server compiles it to find hand-edited scripts. */
    setup: z.unknown().optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type RecipeInspectResult = z.infer<typeof RecipeInspectResultSchema>;

/**
 * `deploy.scripts` (read-only): the script files of the project vault an environment can run as its own deploy script,
 * and, with `path`, that one file with its content (omitted when the secret scan flags it or it is not text).
 */
export const DeployScriptsPayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  path: VaultScriptPathSchema.optional(),
});
export type DeployScriptsPayload = z.infer<typeof DeployScriptsPayloadSchema>;

export const VaultScriptInfoSchema = z.object({
  path: z.string().max(300),
  size: z.number().int().min(0),
  sha256: z.string().length(64),
  executable: z.boolean(),
  /** The file starts with `#!`. */
  shebang: z.boolean(),
  /** What kind of secret the file seems to hold (never the secret). */
  secret: z.string().max(80).nullable(),
});
export type VaultScriptInfo = z.infer<typeof VaultScriptInfoSchema>;

export const DeployScriptsResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    vaultCommit: z.string().nullable(),
    files: z.array(VaultScriptInfoSchema).max(300),
    file: z
      .object({
        path: z.string().max(300),
        sha256: z.string().length(64),
        content: z.string().max(262_144).optional(),
      })
      .optional(),
    /** Why `path` could not be read (missing, a link, too big). */
    fileError: z.string().max(300).optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type DeployScriptsResult = z.infer<typeof DeployScriptsResultSchema>;

/**
 * `recipe.write` (guided deploy setup): replace `<folder>/delivery/` of the project vault with generated files in one commit.
 * Not an envelope command: nothing in it is secret (the runner refuses a file the secret scan flags). `keep` names files of the
 * current `delivery/` that stay as they are (scripts of environments in custom mode). `expectedHash` is the content hash of
 * `files` that the preview showed; a mismatch refuses the write.
 */
export const RecipeWriteFileSchema = z.object({
  path: z.string().min(1).max(200),
  mode: z.enum(['755', '644']),
  content: z.string().max(200_000),
});
export const RecipeWritePayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  files: z.array(RecipeWriteFileSchema).min(1).max(40),
  keep: z.array(z.string().min(1).max(200)).max(20).default([]),
  commitMessage: z.string().min(1).max(200),
  expectedHash: z.string().length(64),
  setupHash: z.string().length(64),
});
export type RecipeWritePayload = z.infer<typeof RecipeWritePayloadSchema>;

export const RecipeWriteResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    committed: z.boolean(),
    pushed: z.boolean(),
    vaultCommit: z.string().nullable(),
    /** What `delivery/` holds now (inspected after the write). */
    inspected: RecipeInspectResultSchema,
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type RecipeWriteResult = z.infer<typeof RecipeWriteResultSchema>;

// ------------------------------------------------------------------------------ CI checks (delivery/ci/<slug>.yml)

/** Announced by a runner that keeps `delivery/ci/` out of the recipe bundle and answers `ci.inspect` / `ci.write`. */
export const CI_CHECKS_CAPABILITY = 'ci-checks:1';

/** Announced by a runner that answers `repo.ci.read` (reading CI configuration files for an import of CI checks). */
export const CI_IMPORT_CAPABILITY = 'ci-import:1';

export const CiInspectPayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
});
export type CiInspectPayload = z.infer<typeof CiInspectPayloadSchema>;

export const CiFileInfoSchema = z.object({
  /** Relative to `delivery/`: `ci/acme__web.yml`. */
  path: z.string().max(300),
  sha256: z.string().length(64),
  /** Parsed and normalized; null when unreadable. */
  definition: z.unknown().nullable(),
  parseError: z.string().max(1000).optional(),
  secret: z.string().max(80).nullable().optional(),
});
export type CiFileInfo = z.infer<typeof CiFileInfoSchema>;

export const CiInspectResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    vaultCommit: z.string().nullable(),
    files: z.array(CiFileInfoSchema).max(50),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type CiInspectResult = z.infer<typeof CiInspectResultSchema>;

export const CiWritePayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  /** Must be `ciFilePath(repo)`: the runner checks it. */
  path: z.string().min(1).max(200),
  repo: z.string().min(1).max(400),
  /** null: remove the file. */
  content: z.string().max(64_000).nullable(),
  expectedSha256: z.string().length(64).nullable(),
  commitMessage: z.string().min(1).max(200),
});
export type CiWritePayload = z.infer<typeof CiWritePayloadSchema>;

export const CiWriteResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    committed: z.boolean(),
    pushed: z.boolean(),
    vaultCommit: z.string().nullable(),
    inspected: CiInspectResultSchema,
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type CiWriteResult = z.infer<typeof CiWriteResultSchema>;

/** `aom deploy probe` (DevOps in a scan): the same fixed probe, answered on the workstation. */
export const DeployProbeParamsSchema = z.object({
  local: z.boolean().optional(),
  sshHosts: z.boolean().optional(),
  /** Only a host that one of the project's deploy targets uses is probed (never an arbitrary alias of ~/.ssh/config). */
  host: z.string().max(64).optional(),
  /** A deploy target of the project, by name: its own host is probed. */
  target: z.string().max(80).optional(),
  composeFile: z.array(z.string().max(300)).max(10).optional(),
  dir: z.array(z.string().max(300)).max(10).optional(),
  url: z.array(z.string().max(300)).max(10).optional(),
});

export const DeployExecPayloadSchema = z.object({
  runId: z.uuid(),
  orgId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string().max(10),
  vault: DeployVaultRefSchema,
  /** The vault commit the recipe was approved at (null for a local vault: the folder's hash is what counts). */
  vaultCommit: z.string().nullable(),
  /** The approved content hash: the runner recomputes it from what it exports, and refuses on a mismatch. */
  hash: z.string().length(64),
  env: z.string().min(1).max(40),
  target: z.object({
    id: z.uuid().nullable(),
    name: z.string().max(80),
    kind: z.string().max(20),
    host: z.string().max(200).nullable(),
    appUrl: z.string().max(500).nullable(),
  }),
  /** The commit to deploy (null: the repository's working branch head, resolved on the workstation and reported). */
  commit: z.string().nullable(),
  repo: z
    .object({
      repoId: z.uuid(),
      name: z.string().max(120),
      remoteUrlNormalized: z.string().max(500),
      workingBranch: z.string().max(200).nullable(),
    })
    .nullable(),
  /** A trial of a recipe that is not approved yet (never production), or a production dry run. */
  trial: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  expiresAt: z.iso.datetime(),
  /**
   * R30 (W14): the target requires a signed runner. Before the rest of the recipe the runner verifies `minisig` against
   * `publicKey` and the artefact on disk (which must hash to `artefactSha256`), writes it beside the artefact
   * (`<artefact>.minisig`) and builds with `RUNNER_RELEASE=own-key` and `AOM_RUNNER_RELEASE_PUBKEY` = `publicKey`; anything
   * that does not verify refuses the deploy. Absent: the target requires no signature.
   */
  signing: z
    .object({
      releaseId: z.uuid(),
      keyId: z.string().regex(/^[0-9A-F]{16}$/),
      publicKey: z.string().regex(/^RW[A-Za-z0-9+/]{54}$/),
      artefact: z.string().min(1).max(300),
      artefactSha256: z.string().regex(/^[0-9a-f]{64}$/),
      minisig: z.string().min(10).max(2048),
    })
    .optional(),
});
export type DeployExecPayload = z.infer<typeof DeployExecPayloadSchema>;

export const DEPLOY_REFUSALS = [
  'hash_mismatch',
  'no_recipe',
  'bad_recipe',
  'unknown_env',
  'target_not_in_recipe',
  'vault_unavailable',
  'commit_unavailable',
  'no_checkout',
  'expired',
  'wrong_workstation',
] as const;

export const DeployExecResultSchema = z.object({
  outcome: z.enum(['succeeded', 'failed', 'refused']),
  /** `hash_mismatch`, `missing_secret:NAME`, ... */
  refused: z.string().max(200).optional(),
  exitCode: z.number().int().nullable().optional(),
  health: z
    .object({ ok: z.boolean(), detail: z.string().max(300).optional() })
    .nullable()
    .optional(),
  smoke: z
    .object({ ok: z.boolean(), detail: z.string().max(300).optional() })
    .nullable()
    .optional(),
  /** What the script printed on its `AOM-DEPLOY {json}` line. */
  deployed: z
    .object({
      commit: z.string().max(64).optional(),
      url: z.string().max(500).optional(),
      version: z.string().max(80).optional(),
    })
    .optional(),
  deployedCommit: z.string().max(64).nullable().optional(),
  /** Redacted. */
  logTail: z.string().max(6000).default(''),
  durationMs: z.number().int().nonnegative().default(0),
  /** The hash the runner computed from what it exported. */
  hash: z.string().length(64).optional(),
  summary: z.string().max(500).default(''),
});
export type DeployExecResult = z.infer<typeof DeployExecResultSchema>;

/** `deploy.secret.set`: one sealed value for a project's recipe, kept only on the workstation. */
export const DeploySecretSetPayloadSchema = z.object({
  projectId: z.uuid(),
  name: z.string().regex(SECRET_NAME),
  keyId: z.string().min(1).max(100),
  ciphertext: z.string().min(1).max(4000),
});
export type DeploySecretSetPayload = z.infer<typeof DeploySecretSetPayloadSchema>;

// ------------------------------------------------------------------------------ IPC (aom deploy ..., aom recipe save)

export const DeployRunParamsSchema = z.object({
  env: z.string().min(1).max(40),
  project: z.string().min(2).max(10).optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  target: z.string().max(80).optional(),
  reason: z.string().max(500).optional(),
});
export const DeployTrialParamsSchema = z.object({
  env: z.string().min(1).max(40),
  project: z.string().min(2).max(10).optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  target: z.string().max(80).optional(),
});
export const DeployStatusParamsSchema = z.object({
  project: z.string().min(2).max(10).optional(),
  run: z.uuid().optional(),
  env: z.string().max(40).optional(),
});
/** `recipe.save` is two server calls: `begin` names the vault, `done` reports what the workstation wrote. */
export const RecipeSaveParamsSchema = z.discriminatedUnion('phase', [
  z.object({
    phase: z.literal('begin'),
    project: z.string().min(2).max(10),
    /** Set by the runner (never the agent) when this computer has the maintenance permission on. */
    maintenance: z.literal(true).optional(),
  }),
  z.object({
    phase: z.literal('done'),
    project: z.string().min(2).max(10),
    inspected: RecipeInspectResultSchema,
    maintenance: z.literal(true).optional(),
  }),
]);

/** Announced by a runner that answers `recipe.files` (the text of `delivery/` for review on the Environments page). */
export const RECIPE_FILES_CAPABILITY = 'recipe-files:1';
/** The most text of one file `recipe.files` sends; a bigger file is listed without its content. */
export const RECIPE_FILE_MAX_TEXT = 262_144;
/** The most text `recipe.files` sends in total; later files are listed without their content. */
export const RECIPE_FILES_MAX_TOTAL = 1_572_864;

/**
 * `recipe.files` (read-only): every file of `<folder>/delivery/` with its text, so the Owner can read what an approval of
 * the recipe covers. A git vault is read at `commit` (the observed vault commit); a local vault is the folder as it is.
 */
export const RecipeFilesPayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  /** The observed recipe hash the server asked for (the server compares; the runner ignores it). */
  expectHash: z.string().length(64).optional(),
});
export type RecipeFilesPayload = z.infer<typeof RecipeFilesPayloadSchema>;

export const RecipeFileTextSchema = z.object({
  /** Relative to `delivery/`. */
  path: z.string().max(300),
  mode: z.enum(['755', '644']),
  sha256: z.string().length(64),
  size: z.number().int().min(0),
  /** Absent when the file is not shown (`omitted` says why). */
  content: z.string().max(RECIPE_FILE_MAX_TEXT).optional(),
  omitted: z.enum(['secret', 'binary', 'too_big', 'total_limit']).optional(),
});
export type RecipeFileText = z.infer<typeof RecipeFileTextSchema>;

export const RecipeFilesResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    vaultCommit: z.string().nullable(),
    /** The bundle hash an approval of these files binds to. */
    hash: z.string().length(64),
    files: z.array(RecipeFileTextSchema).max(200),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export type RecipeFilesResult = z.infer<typeof RecipeFilesResultSchema>;
