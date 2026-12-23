/**
 * Names a build argument (or the deploy secret it reads) cannot have, because the generated deploy scripts, the shell or
 * Docker rely on them. One list for the server, the web page and the runner's tests. Case-sensitive, as the shell is.
 */

/** Every UPPER-CASE variable the generated scripts (this computer, server, own script, direct) set or read. */
const SCRIPT_OWN = [
  'DRY_RUN',
  'COMMIT',
  'CHECKOUT',
  'SHORT',
  'TAG',
  'IMAGE',
  'SERVICE',
  'PREVIOUS',
  'ENV_NAME',
  'KEEP_IMAGES',
  'HEALTH_URL',
  'HEALTH_TIMEOUT',
  'ONE_SHOT',
  'ONESHOT_TIMEOUT',
  'LOCK_DIR',
  'LOCK_PROJECT',
  'WORK',
  'OVERRIDE',
  'BACK',
  'SWITCHED',
  'FINISHED',
  'BACKUP_FILE',
  'BACKUP_DIR',
  'DB_SERVICE',
  'DB_USER',
  'DB_NAME',
  'DB_ENGINE',
  'DB_FILE',
  'KEEP_BACKUPS',
  'RUN_SERVICE',
  'HOST',
  'SSH_CMD',
  'SSH_OPTS',
  'REMOTE_PRE',
  'IMAGE_VAR',
  'REGISTRY',
  'SRC_DIR',
  'SRC_DEST',
  'APP_DIR',
  'STATE',
  'VAR',
  'VAL',
  'CURRENT_IMAGE',
  'RUNNING_IMAGE',
  'OVERRIDE_BEFORE',
  'ENGINE_VERSION',
  'OWN',
  'OWN_PATH',
  'OWN_SHA256',
  'OWN_ARGS',
  'ROLLBACK_SERVICES',
  'PREV_IDS',
  'MANAGER',
  'UNIT',
  'UNIT_LABEL',
  'SCOPE',
  'USE_SUDO',
  'PM2_NAME',
  'CURRENT_LINK',
  'KEEP_RELEASES',
  'ADOPT',
  'ADOPT_STARTED',
  'ADOPT_DONE',
  'RELEASE',
  'PREVIOUS_TARGET',
  'RUNNING_RELEASE',
  'LINK_KIND',
  'FLIPPED',
  'RESTART_FAILED',
  'ROLLBACK_ON',
  'QUIET',
  'S',
  'RELEASE_FROM',
  'RELEASE_TO',
  'BUILD_DIR',
] as const;

/** What the shell and the programs the script starts read. */
const SHELL_READS = [
  'PATH',
  'HOME',
  'IFS',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'SECONDS',
  'LC_ALL',
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'SSH_AUTH_SOCK',
] as const;

/** Exact names that cannot be used. */
export const RESERVED_SCRIPT_NAMES: readonly string[] = [...SCRIPT_OWN, ...SHELL_READS];

/** Name prefixes that cannot be used. */
export const RESERVED_NAME_PREFIXES: readonly string[] = [
  'AOM_DEPLOY_',
  'AOM_BA_',
  'DOCKER_',
  'COMPOSE_',
  'BASH_',
  'LD_',
];

const NUMBERED = /^(SERVICE|IMAGE|TAG|PREVIOUS)_[0-9]+$/;
const OWN = new Set<string>(SCRIPT_OWN);
const SHELL = new Set<string>(SHELL_READS);

/** Why a build argument, or any deploy secret (each is exported to the deploy script), cannot have this name, or null when it can. */
export function reservedBuildArgReason(name: string): string | null {
  if (OWN.has(name) || NUMBERED.test(name)) return `the deploy script uses ${name} for its own value`;
  if (SHELL.has(name) || name.startsWith('BASH_') || name.startsWith('LD_'))
    return `the shell and the programs the script starts read ${name}`;
  if (name.startsWith('DOCKER_') || name.startsWith('COMPOSE_'))
    return `${name} tells Docker or Compose which engine, project or files to use`;
  if (name.startsWith('AOM_DEPLOY_'))
    return 'names starting with AOM_DEPLOY_ come from the computer that deploys';
  if (name.startsWith('AOM_BA_')) return 'the script carries build arguments in AOM_BA_ names';
  return null;
}
