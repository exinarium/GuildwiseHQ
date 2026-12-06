import { z } from 'zod';
import { isSafeVaultPath } from '../vaults/index.ts';

/**
 * The project's own deploy script: a file of the project vault that an environment runs instead of Guildwise's steps.
 * It is pinned by reference (vault path + sha256 of its content) in setup.json and recipe.yaml, so the approved bundle
 * hash covers the pin. The runner re-reads and re-hashes the file right before a deploy and runs the bytes it hashed.
 */

/** Announced by a runner that checks and runs an own deploy script and answers `deploy.scripts`. */
export const DEPLOY_OWN_SCRIPT_CAPABILITY = 'deploy-own-script:1';

/** A file of the project vault, vault-root-relative: no leading /, no .., no hidden segment (.git, .claude, ...). */
export const VaultScriptPathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/, 'a file in the project vault, like deploy/gwp/deploy-uat.sh')
  .refine(
    (p) => isSafeVaultPath(p) && !p.split('/').some((s) => s.startsWith('.')),
    'a file inside the project vault (no leading /, no .., no hidden folders)',
  );

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 in lowercase hex');

/** What recipe.yaml pins for an environment. */
export const OwnScriptPinSchema = z.object({ path: VaultScriptPathSchema, sha256: Sha256HexSchema });
export type OwnScriptPin = z.infer<typeof OwnScriptPinSchema>;

export const OwnScriptArgSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9._/:=@+,%-]*$/, 'letters, digits and . _ / : = @ + , % - only');

/**
 * Why a vault path cannot be an own deploy script, or null. `projectFolder` is the project's folder in the vault
 * (`projects/<key>`): its `delivery/` folder is the approved bundle itself and is refused.
 */
export function ownScriptPathProblem(path: string, projectFolder: string): string | null {
  const r = VaultScriptPathSchema.safeParse(path);
  if (!r.success) return r.error.issues[0]?.message ?? 'not a file of the project vault';
  const bundle = `${projectFolder.replace(/\/+$/, '')}/delivery/`;
  if (path === bundle.slice(0, -1) || path.startsWith(bundle))
    return `${path} is inside ${bundle}: that folder holds Guildwise's own deploy files`;
  return null;
}

/** The variables an own script gets from the runner, besides the environment's secrets (one list for preview and docs). */
export const OWN_SCRIPT_ENV_NAMES = [
  'AOM_DEPLOY_COMMIT',
  'AOM_DEPLOY_CHECKOUT',
  'AOM_DEPLOY_ENV',
  'AOM_DEPLOY_PROJECT_ID',
  'AOM_DEPLOY_TARGET',
  'AOM_DEPLOY_HOST',
  'AOM_DEPLOY_APP_URL',
  'AOM_DEPLOY_DRY_RUN',
  'AOM_DEPLOY_ENV_FILE',
  'AOM_DEPLOY_OWN_SCRIPT',
  'AOM_DEPLOY_OWN_SCRIPT_SHA256',
] as const;

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export interface OwnScriptPreview {
  path: string;
  sha256: string;
  /** The exact command line the wrapper runs (in the checkout). */
  command: string;
  cwd: string;
  /** Variable names; secrets as `NAME=****`. Values never reach the server. */
  env: string[];
  /** The services whose previous version is put back when the update fails. */
  rollbackServices: string[];
}

export function ownScriptPreview(
  own: { path: string; sha256: string; args?: readonly string[]; services?: readonly string[] },
  primaryService: string,
  secretNames: readonly string[],
): OwnScriptPreview {
  return {
    path: own.path,
    sha256: own.sha256,
    command: ['"$AOM_DEPLOY_OWN_SCRIPT"', ...(own.args ?? []).map(quote)].join(' '),
    cwd: 'the checkout of the commit being deployed',
    env: [...OWN_SCRIPT_ENV_NAMES, ...secretNames.map((n) => `${n}=****`)],
    rollbackServices: [primaryService, ...(own.services ?? [])],
  };
}

/** The sentence for a runner refusal about an own script, or null for any other refusal. */
export function ownScriptRefusalText(refused: string): string | null {
  const m = /^script_(changed|missing|unreadable):(.+)$/.exec(refused);
  if (!m) return null;
  const p = m[2] as string;
  if (m[1] === 'changed') return `script changed since approval, approve again (${p})`;
  if (m[1] === 'missing')
    return `the deploy script ${p} is not in the vault any more: pick it again and approve`;
  return `the deploy script ${p} could not be read from the vault (a link, a folder or too big)`;
}
