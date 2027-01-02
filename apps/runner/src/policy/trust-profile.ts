import { isAbsolute, relative, resolve } from 'node:path';
import type { Policy } from './schema.ts';

/**
 * The trust profile chosen on this computer (Approvals on this computer). `standard` lets the routine DevOps actions
 * listed below run without a local yes; `strict` (and a policy without the field) asks for everything, as in 1.10.x.
 * Never taken from the server. The ceiling, "setup pending" and the deny lists still apply above every entry.
 */
export type TrustProfile = 'strict' | 'standard';
export type ProfileAction = 'toolInstall' | 'codeFolderWrites' | 'dependencyInstalls' | 'dockerViaGatekeeper';

/**
 * What Standard allows without a local yes. THE place to adjust (docs/RUNNER.md, "Trust profile").
 * Owner decision 2026-12-02: dependency installs are NOT part of Standard; they still ask once.
 */
export const STANDARD_ALLOWS: Readonly<Record<ProfileAction, boolean>> = {
  toolInstall: true,
  codeFolderWrites: true,
  dependencyInstalls: false,
  dockerViaGatekeeper: true,
};

/** Plain lines for the approvals page and the docs, one per entry of `STANDARD_ALLOWS`. */
export const STANDARD_DESCRIPTION: Readonly<Record<ProfileAction, string>> = {
  toolInstall: "Download checksum-verified tools into the Guildwise app's own toolchains folder.",
  codeFolderWrites: "Clone and write in new folders inside the Guildwise app's code folder.",
  dependencyInstalls: "Install a project's dependencies (pnpm install and the like).",
  dockerViaGatekeeper:
    "Use Docker, only through the Guildwise app's Docker gatekeeper and only where this computer allows it.",
};

/** What the owner types to choose Balanced (exact, case-sensitive). The older sentence is still accepted. */
export const STANDARD_ACCEPT_PHRASE = 'I accept Balanced';
/** The 1.x sentence, still accepted so an owner who follows older instructions is not refused. Never shown. */
export const STANDARD_ACCEPT_PHRASE_OLD = 'I accept the Standard profile';
/** Whether the typed sentence chooses Balanced: the current or the older sentence, both exact and case-sensitive. */
export const isStandardAcceptance = (typed: string): boolean =>
  typed === STANDARD_ACCEPT_PHRASE || typed === STANDARD_ACCEPT_PHRASE_OLD;

export const profileOf = (p: Pick<Policy, 'trustProfile'>): TrustProfile => p.trustProfile ?? 'strict';

export const profileAllows = (p: Pick<Policy, 'trustProfile'>, a: ProfileAction): boolean =>
  profileOf(p) === 'standard' && STANDARD_ALLOWS[a];

/** The descriptions of what the Standard profile allows right now (entries that are true). */
export const standardContents = (): string[] =>
  (Object.keys(STANDARD_ALLOWS) as ProfileAction[])
    .filter((k) => STANDARD_ALLOWS[k])
    .map((k) => STANDARD_DESCRIPTION[k]);

/** Tool downloads without asking: the old local tick OR the Standard profile, setup done either way. */
export const toolDownloadsAllowed = (p: {
  trustProfile?: TrustProfile | undefined;
  toolInstall?: boolean | undefined;
  setupDone?: boolean | undefined;
}): boolean => (p.toolInstall === true || profileAllows(p, 'toolInstall')) && p.setupDone === true;

/** Strictly inside one of the code folders (never the folder itself). Lexical, on resolved paths. */
export function inCodeFolder(path: string, codeRoots: readonly string[]): boolean {
  if (!isAbsolute(path)) return false;
  const target = resolve(path);
  return codeRoots.some((root) => {
    if (!isAbsolute(root)) return false;
    const rel = relative(resolve(root), target);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  });
}

/** Why a held kind is beyond Standard, in plain words (null under Strict: nothing is "beyond" when everything asks). */
export function beyondKind(p: Pick<Policy, 'trustProfile'>, kind: string): string | null {
  if (profileOf(p) !== 'standard') return null;
  switch (kind) {
    case 'deploy.exec':
    case 'deploy.commit_redeploy':
      return 'a deploy is not covered by Balanced';
    case 'recipe.write':
      return 'writing a deploy recipe is not covered by Balanced';
    case 'devops.task':
      return 'a DevOps run outside the safety box is not covered by Balanced';
    default:
      return `${kind} is not covered by Balanced`;
  }
}

/**
 * A12.4: the repositories of an env.ensure whose dependency installs run without a local yes: Standard, setup done, and
 * the repository listed in `dependencyInstallRepos` (accepted at setup). Strict or setup pending: none.
 */
export function depsAllowedFor(
  p: Pick<Policy, 'trustProfile' | 'setupDone' | 'dependencyInstallRepos'>,
  repos: readonly { remoteUrlNormalized: string }[],
): string[] {
  if (profileOf(p) !== 'standard' || p.setupDone !== true) return [];
  const ids = repos.map((r) => r.remoteUrlNormalized);
  if (STANDARD_ALLOWS.dependencyInstalls) return ids;
  const allowed = p.dependencyInstallRepos ?? {};
  return ids.filter((id) => allowed[id] === true);
}

/** Beyond line for a repository whose dependency install still asks under Standard. */
export const depsBeyond = (name: string): string =>
  `install the dependencies of ${name}: this repository was added after Balanced was accepted, so its installs still ask`;

/** Beyond line for an accepted repository's dependency step that waits only for a deferred tool. */
export const waitsOnToolBeyond = (item: string, tools: readonly string[]): string =>
  `${item} is waiting on the deferred tool${tools.length > 1 ? 's' : ''} ${tools.join(', ')}: the repository's installs are accepted and run once ${tools.length > 1 ? 'they are' : 'it is'} installed`;

export const SETUP_BEYOND = 'setup is not finished on this computer: the profile applies only after setup';
