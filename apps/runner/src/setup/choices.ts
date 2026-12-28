import { normalizeRemoteUrl, urlHasPassword } from '@aom/shared';
import type { Policy } from '../policy/schema.ts';
import type { RepoOffer, SetupOffer } from './offers.ts';
import { type DockerMode, SetupError, type SetupOptions } from './options.ts';
import { cliHint } from '../policy/local-command.ts';

/**
 * The installer's one screen of choices (easy-runner-setup), as a pure model: the items, their safe defaults, the edits,
 * and how names map to ids. `screen.ts` renders it and reads the edits; `setup.ts` writes the result to policy.json.
 *
 * [S4] The screen starts from the current policy: "No" and "Ask me first" apply only to what the policy does not hold
 * yet. `--yes` never revokes a grant; only an explicit flag (`--devops-orgs none`) or an edit removes one.
 */

export interface OrgItem {
  key: string;
  orgId: string;
  orgName: string;
  role: string;
  agentId?: string;
  agentName?: string;
  /** A grant the policy holds for an organisation the server no longer offers: kept unless edited away. */
  notOffered?: boolean;
  /**
   * UAT 1.10.0 finding 2: the policy granted this organisation's helper under an agent id the server no longer reports
   * for this workstation (a new workstation or a newly hired DevOps engineer). The item carries the CURRENT agent id from
   * the offers; this is the stale one it replaces when the grant is written.
   */
  replaces?: string;
  allow: boolean;
}

/** Item 12: the maintenance permission per offered organization (12a, 12b, ...). Never from a flag or a preset. */
export interface MaintenanceItem {
  key: string;
  orgId: string;
  orgName: string;
  on: boolean;
}

/** Item 12's key prefix on the screen (after 11; existing items are never renumbered). */
export const MAINTENANCE_KEY = '12';

export interface RepoItem {
  key: string;
  /** The normalized form policy.json keys on (github.com/owner/repo). */
  id: string;
  name: string;
  allow: boolean;
}

export interface Choices {
  orgs: OrgItem[];
  devopsRequests: 'ask' | 'auto';
  docker: DockerMode;
  dockerOptions: DockerMode[];
  deploy: 'ask' | 'off';
  repos: RepoItem[];
  ytdlp: boolean;
  /**
   * Item 7 (UAT 1.10.0 finding 3): may the DevOps helpers install the tools projects need? Safe default No. Written to
   * the policy only when it was chosen (here or before), so a re-run never turns off a switch set on the website.
   */
  devopsInstall: boolean;
  devopsInstallChosen: boolean;
  /**
   * quiet-approvals item 8 [D3]: DevOps may download the tools projects need (checksum-checked, runner's own folder)
   * without asking. Default Yes, but only for a machine where it was never chosen (S4): a re-run keeps the choice.
   */
  toolInstall: boolean;
  /** quiet-approvals item 9 [B4]: the daily tidy-up runs as a fixed routine without asking. Default Yes (unset only). */
  hygiene: boolean;
  /**
   * quiet-approvals item 10 (D6/D9, D10 defaults): the most DevOps may ever be given from a Desk click. Docker (default Yes)
   * and internet for test containers (default No); extra folders are chosen on the approvals page only.
   */
  ceilingDocker: boolean;
  containerEgress: boolean;
  /**
   * A12.4 item 0: the trust profile as the policy holds it now (absent = strict). Never from a flag or the server's
   * offers: only the typed acceptance at this keyboard (`standardAccepted`) widens it, and an edit of item 0 narrows it.
   */
  trustProfile: 'strict' | 'standard';
  /** The Standard sentence was typed in THIS run (writes the profile, the repositories and the code folders). */
  standardAccepted: boolean;
  /** The repositories whose dependency installs already run without asking (the policy's list). */
  depsRepoIds: string[];
  /** The runner's code folders that may go into the ceiling (filled by setup; refused folders are left out). */
  codeFolders: string[];
  /**
   * Item 11: download the browser end-to-end tests use (Playwright Chromium) into the runner's shared browser cache now.
   * Opt-in (default No). Never written to the policy: setup runs the install, or the environment check does it later.
   */
  e2eBrowser: boolean;
  /** This runner has a pinned (checksum-known) browser build for this platform; the line is hidden otherwise. */
  e2eBrowserSupported: boolean;
  /** The runner's own revision is already in the shared cache: the line shows Installed and cannot be edited. */
  e2eBrowserInstalled: boolean;
  /** What the typed Standard acceptance turned on in this run (absent: nothing). Never written to the policy. */
  standardPreset?: StandardPreset;
  /**
   * Item 12: the maintenance permission per offered organization, as the policy holds it (absent: off). Only an edit at
   * this keyboard changes it: no flag, no preset, `--yes` keeps it. Not written by `applyChoices`; setup switches it
   * through `switchMaintenance` (one log line per change).
   */
  maintenance?: MaintenanceItem[];
}

/**
 * What the typed Standard acceptance turned on in THIS run, with the value each row had just before. Narrowing item 0
 * to Strict puts these rows back; editing a row by hand removes it from here.
 */
export interface StandardPreset {
  /** Keys of helper rows (1a, 1b, ...) that the acceptance turned from No to Yes. */
  orgs: string[];
  /** Item 7 before the acceptance, recorded only when the acceptance changed what row 7 shows. */
  devopsInstall?: { value: boolean; chosen: boolean };
}

/** Item 11's key on the screen (after 10b; existing items are never renumbered). */
export const E2E_BROWSER_KEY = '11';

export interface ChoicesInput {
  current: Policy;
  orgs: readonly SetupOffer[];
  repos: readonly RepoOffer[];
  opts: SetupOptions;
  platform: NodeJS.Platform;
  /** A person answers at the keyboard (the macOS Docker Desktop default needs their typed acceptance). */
  interactive?: boolean;
  /** Item 11: the runner's own E2E browser on this machine (absent: not offered). */
  e2eBrowser?: { supported: boolean; installed: boolean };
}

const letter = (i: number): string =>
  i < 26 ? String.fromCharCode(97 + i) : `${letter(Math.floor(i / 26) - 1)}${letter(i % 26)}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `--devops-orgs` entries (exact names, case-insensitive, or ids) -> offered organisations. An unknown or ambiguous name,
 * or an organisation without a DevOps helper on this workstation, stops the install.
 */
export function resolveOrgs(spec: readonly string[], offers: readonly SetupOffer[]): SetupOffer[] {
  const out: SetupOffer[] = [];
  for (const raw of spec) {
    const s = raw.trim();
    const hits = UUID_RE.test(s)
      ? offers.filter((o) => o.orgId.toLowerCase() === s.toLowerCase())
      : offers.filter((o) => o.orgName.toLowerCase() === s.toLowerCase());
    if (hits.length === 0)
      throw new SetupError(
        `organization ${JSON.stringify(s)} is not one the server offers for this workstation (names: ${offers.map((o) => o.orgName).join(', ') || 'none'})`,
      );
    if (hits.length > 1)
      throw new SetupError(
        `more than one organization is called ${JSON.stringify(s)}: use its id instead (${hits.map((o) => o.orgId).join(', ')})`,
      );
    const o = hits[0] as SetupOffer;
    if (!o.devopsAgentId)
      throw new SetupError(
        `${o.orgName} (${o.orgId}) has no DevOps engineer on this workstation yet: hire one, then run setup again (or \`${cliHint(`devops grant ${o.orgId}`)}\`)`,
      );
    if (!out.some((x) => x.orgId === o.orgId)) out.push(o);
  }
  return out;
}

/** `--allow-scripts` entries must be offered repositories (by URL or name). Returns their normalized ids. */
export function resolveRepos(spec: readonly string[], offers: readonly RepoOffer[]): string[] {
  return spec.map((raw) => {
    const s = raw.trim();
    // never echoed: the error must not print the password back
    if (urlHasPassword(s))
      throw new SetupError(
        '--allow-scripts: a repository address with a password is refused; give it without one',
      );
    let id: string | null = null;
    try {
      id = normalizeRemoteUrl(s);
    } catch {
      id = null;
    }
    const hit = offers.find(
      (r) => (id && safeNormalize(r.url) === id) || r.name.toLowerCase() === s.toLowerCase(),
    );
    if (!hit)
      throw new SetupError(
        `--allow-scripts ${JSON.stringify(s)} is not a repository of a project this workstation works for`,
      );
    return safeNormalize(hit.url) ?? hit.url;
  });
}

function safeNormalize(url: string): string | null {
  try {
    return normalizeRemoteUrl(url);
  } catch {
    return null;
  }
}

/** The Docker modes item 3 offers on this platform. */
export function dockerOptionsFor(
  platform: NodeJS.Platform,
  opts: SetupOptions,
  current?: Pick<Policy, 'docker' | 'setupDone'>,
): DockerMode[] {
  if (platform === 'win32') return ['none'];
  if (platform === 'darwin') {
    const o: DockerMode[] = opts.dockerFound === 'desktop' || opts.dockerSocket ? ['none', 'host'] : ['none'];
    // a re-run offers the mode the machine already has
    if (current?.setupDone && current.docker === 'host' && !o.includes('host')) o.push('host');
    return o;
  }
  const o: DockerMode[] = ['rootless', 'none', 'host'];
  if (
    (opts.dockerFound === 'shared' && opts.dockerSocket) ||
    (current?.setupDone && current.docker === 'shared')
  )
    o.push('shared');
  return o;
}

function dockerDefault(input: ChoicesInput, options: readonly DockerMode[]): DockerMode {
  const { opts, current, platform } = input;
  if (opts.docker) return opts.docker;
  // [S4] a re-run keeps what this machine already chose
  // (never a default or a re-detected mode: a shared choice stays shared even without the installer's hints)
  if (current.setupDone) return current.docker;
  // Owner 2026-11-21: "If mac cannot run rootless docker, and we detect docker on mac then we use that docker setup".
  // Still guarded: choosing it asks for the typed "root-equivalent" after the /Users warning; declining gives none.
  if (
    platform === 'darwin' &&
    input.interactive &&
    opts.dockerFound === 'desktop' &&
    options.includes('host')
  )
    return 'host';
  return platform === 'linux' || platform === 'freebsd' ? 'rootless' : 'none';
}

/** The screen's starting point: the current policy, then the flags, then the safe defaults. */
export function initialChoices(input: ChoicesInput): Choices {
  const { current, opts } = input;
  // item 1: organisations
  const explicit =
    opts.devopsOrgs === undefined
      ? null
      : opts.devopsOrgs === 'none'
        ? []
        : resolveOrgs(opts.devopsOrgs, input.orgs);
  const orgs: OrgItem[] = input.orgs.map((o) => {
    const held = current.devops.agents[o.orgId];
    const allow = explicit ? explicit.some((x) => x.orgId === o.orgId) : !!held;
    // the organisation's helper as the server reports it NOW; a grant for another agent id is stale and is replaced
    const agentId = o.devopsAgentId ?? held;
    const stale = !!held && !!o.devopsAgentId && held !== o.devopsAgentId;
    return {
      key: '',
      orgId: o.orgId,
      orgName: o.orgName,
      role: o.role,
      ...(agentId ? { agentId } : {}),
      ...(stale ? { replaces: held } : {}),
      ...(o.devopsAgentName && agentId === o.devopsAgentId ? { agentName: o.devopsAgentName } : {}),
      allow,
    };
  });
  for (const [orgId, agentId] of Object.entries(current.devops.agents))
    if (!orgs.some((o) => o.orgId === orgId))
      orgs.push({
        key: '',
        orgId,
        orgName: `organization ${orgId.slice(0, 8)}`,
        role: 'unknown',
        agentId,
        notOffered: true,
        allow: explicit === null,
      });
  orgs.forEach((o, i) => {
    o.key = `1${letter(i)}`;
  });
  // item 5: install scripts per offered repository
  const extra = opts.allowScripts ? resolveRepos(opts.allowScripts, input.repos) : [];
  const repos: RepoItem[] = [];
  for (const r of input.repos) {
    const id = safeNormalize(r.url);
    if (!id || repos.some((x) => x.id === id)) continue;
    repos.push({
      key: '',
      id,
      name: r.name,
      allow: current.installScripts[id] === true || extra.includes(id),
    });
  }
  repos.forEach((r, i) => {
    r.key = `5${letter(i)}`;
  });
  const dockerOptions = dockerOptionsFor(input.platform, opts, current);
  const e2eBrowserSupported = input.e2eBrowser?.supported === true;
  const e2eBrowserInstalled = e2eBrowserSupported && input.e2eBrowser?.installed === true;
  const maintenance: MaintenanceItem[] = input.orgs.map((o, i) => ({
    key: `${MAINTENANCE_KEY}${letter(i)}`,
    orgId: o.orgId,
    orgName: o.orgName,
    on: Object.hasOwn(current.devops.maintenance ?? {}, o.orgId.toLowerCase()),
  }));
  return {
    orgs,
    maintenance,
    devopsRequests: opts.devopsRequests ?? current.devopsRequests,
    docker: dockerDefault(input, dockerOptions),
    dockerOptions,
    deploy: opts.deploy ?? current.deploy,
    repos,
    ytdlp: opts.withYtdlp ?? true,
    devopsInstall: current.devopsInstall ?? false,
    devopsInstallChosen: current.devopsInstall !== undefined,
    toolInstall: opts.toolInstall ?? current.toolInstall ?? true,
    hygiene: (opts.hygiene ?? current.hygiene ?? 'run') === 'run',
    ceilingDocker: opts.ceilingDocker ?? current.ceiling.docker,
    containerEgress: opts.containerEgress ?? current.ceiling.containerEgress,
    trustProfile: current.trustProfile ?? 'strict',
    standardAccepted: false,
    depsRepoIds: Object.keys(current.dependencyInstallRepos ?? {}).sort(),
    codeFolders: [],
    // opt-in only: --yes, no keyboard and a scripted install keep No
    e2eBrowser: e2eBrowserSupported && !e2eBrowserInstalled && opts.withPlaywrightBrowser === true,
    e2eBrowserSupported,
    e2eBrowserInstalled,
  };
}

/** The offered repositories whose dependency installs would still ask (not in the policy's list yet). */
export const reposNotAllowed = (c: Choices): RepoItem[] =>
  c.repos.filter((r) => !c.depsRepoIds.includes(r.id));

/**
 * A12.4: the typed Standard acceptance. Every offered helper starts at Yes and item 7 at Yes; the screen may still set
 * any of them back (narrowing). The profile, the repositories and the code folders are written by `applyChoices`.
 */
export function acceptStandard(c: Choices): Choices {
  const next: Choices = structuredClone(c);
  next.standardAccepted = true;
  next.depsRepoIds = [...new Set([...next.depsRepoIds, ...next.repos.map((r) => r.id)])].sort();
  // a re-run under Standard: the sentence adds exactly the repositories listed as new, nothing else
  if (c.trustProfile === 'standard') {
    next.codeFolders = [];
    return next;
  }
  next.trustProfile = 'standard';
  const orgs: string[] = [];
  for (const o of next.orgs)
    if (o.agentId && !o.notOffered) {
      // only rows the preset actually changes are remembered
      if (!o.allow) orgs.push(o.key);
      o.allow = true;
    }
  const item7Shown = c.devopsInstallChosen && c.devopsInstall;
  next.devopsInstall = true;
  next.devopsInstallChosen = true;
  next.standardPreset = {
    orgs,
    ...(item7Shown ? {} : { devopsInstall: { value: c.devopsInstall, chosen: c.devopsInstallChosen } }),
  };
  return next;
}

/**
 * A6: a preset as today's terminal path makes it. Balanced is the typed Standard acceptance; Strict is Enter on a Strict
 * policy (nothing changes) or item 0 narrowed from Standard. There is no third value and no default.
 */
export function presetChoices(c: Choices, preset: 'balanced' | 'strict'): Choices {
  if (preset === 'balanced') return acceptStandard(c);
  if (preset === 'strict') return c.trustProfile === 'standard' ? chooseStrict(c) : c;
  throw new SetupError('choose Balanced or Strict');
}

/** The rows `chooseStrict` would put back to what they showed before the Standard acceptance (helpers, then '7'). */
export function standardPresetRows(c: Choices): string[] {
  const p = c.standardPreset;
  if (!p) return [];
  return [
    ...c.orgs.filter((o) => p.orgs.includes(o.key)).map((o) => o.key),
    ...(p.devopsInstall ? ['7'] : []),
  ];
}

/**
 * A12.4: item 0 narrowed to Strict (drops the repository list too). Rows the Standard acceptance of this run turned on,
 * and not edited by hand since, go back to what they showed before. Never raises a value.
 */
export function chooseStrict(c: Choices): Choices {
  const next: Choices = {
    ...structuredClone(c),
    trustProfile: 'strict',
    standardAccepted: false,
    depsRepoIds: [],
  };
  const p = next.standardPreset;
  delete next.standardPreset;
  if (!p) return next;
  for (const o of next.orgs) if (p.orgs.includes(o.key)) o.allow = false;
  if (p.devopsInstall) {
    next.devopsInstall = p.devopsInstall.value;
    next.devopsInstallChosen = p.devopsInstall.chosen;
  }
  return next;
}

/** The keys a person may type on the screen. Items 1 and 5 are hidden when nothing is offered. */
export function editableKeys(c: Choices): string[] {
  return [
    ...c.orgs.filter((o) => o.agentId).map((o) => o.key),
    '2',
    ...(c.dockerOptions.length > 1 ? ['3'] : []),
    '4',
    ...c.repos.map((r) => r.key),
    '6',
    '7',
    '9',
    '10a',
    '10b',
    ...(c.e2eBrowserSupported && !c.e2eBrowserInstalled ? [E2E_BROWSER_KEY] : []),
    ...(c.maintenance ?? []).map((m) => m.key),
  ];
}

/** Applies one edit (pure). An organisation without a helper cannot be chosen. */
export function applyEdit(c: Choices, key: string, value: boolean | string): Choices {
  const next: Choices = structuredClone(c);
  const org = next.orgs.find((o) => o.key === key);
  if (org) {
    if (!org.agentId) throw new SetupError(`${org.orgName} has no DevOps helper on this workstation yet`);
    org.allow = value === true;
    // set by hand: no longer the Standard preset
    if (next.standardPreset) next.standardPreset.orgs = next.standardPreset.orgs.filter((k) => k !== key);
    return next;
  }
  const m = next.maintenance?.find((x) => x.key === key);
  if (m) {
    if (typeof value !== 'boolean') throw new SetupError(`not an item on this screen: ${key}`);
    m.on = value;
    return next;
  }
  const repo = next.repos.find((r) => r.key === key);
  if (repo) {
    repo.allow = value === true;
    return next;
  }
  if (key === '2' && (value === 'ask' || value === 'auto')) next.devopsRequests = value;
  else if (key === '3' && typeof value === 'string' && (next.dockerOptions as string[]).includes(value))
    next.docker = value as DockerMode;
  else if (key === '4' && (value === 'ask' || value === 'off')) next.deploy = value;
  else if (key === '6' && typeof value === 'boolean') next.ytdlp = value;
  else if (key === '7' && typeof value === 'boolean') {
    next.devopsInstall = value;
    next.devopsInstallChosen = true;
    if (next.standardPreset) delete next.standardPreset.devopsInstall;
  } else if (key === '8' && typeof value === 'boolean') next.toolInstall = value;
  else if (key === '9' && typeof value === 'boolean') next.hygiene = value;
  else if (key === '10a' && typeof value === 'boolean') next.ceilingDocker = value;
  else if (key === '10b' && typeof value === 'boolean') next.containerEgress = value;
  else if (
    key === E2E_BROWSER_KEY &&
    typeof value === 'boolean' &&
    next.e2eBrowserSupported &&
    !next.e2eBrowserInstalled
  )
    next.e2eBrowser = value;
  else throw new SetupError(`not an item on this screen: ${key}`);
  return next;
}

/** The grants the choices move from a stale agent id to the current one (for the log and the summary). */
export function replacedGrants(
  c: Choices,
): Array<{ orgId: string; orgName: string; from: string; to: string; agentName?: string }> {
  return c.orgs
    .filter((o) => o.allow && o.agentId && o.replaces)
    .map((o) => ({
      orgId: o.orgId,
      orgName: o.orgName,
      from: o.replaces as string,
      to: o.agentId as string,
      ...(o.agentName ? { agentName: o.agentName } : {}),
    }));
}

/** Writes items 1, 2, 4, 5, 7, 8 and 9 into the next policy (item 3 goes through the Docker step, item 6 runs the install). */
export function applyChoices(c: Choices, next: Policy): void {
  const agents: Record<string, string> = {};
  for (const o of c.orgs) if (o.allow && o.agentId) agents[o.orgId] = o.agentId;
  next.devops = { ...next.devops, agents };
  next.devopsRequests = c.devopsRequests;
  next.deploy = c.deploy;
  if (c.devopsInstallChosen) next.devopsInstall = c.devopsInstall;
  next.toolInstall = c.toolInstall;
  next.hygiene = c.hygiene ? 'run' : 'ask';
  next.ceiling = { ...next.ceiling, docker: c.ceilingDocker, containerEgress: c.containerEgress };
  const scripts = { ...next.installScripts };
  for (const r of c.repos) {
    if (r.allow) scripts[r.id] = true;
    else delete scripts[r.id];
  }
  next.installScripts = scripts;
  // A12.4 item 0: only a typed acceptance widens; Enter or --yes writes nothing (a Strict policy stays byte-identical)
  if (c.standardAccepted && c.trustProfile === 'standard') {
    next.trustProfile = 'standard';
    if (c.depsRepoIds.length)
      next.dependencyInstallRepos = Object.fromEntries(c.depsRepoIds.map((id) => [id, true as const]));
    const roots = [...next.ceiling.mountRoots];
    for (const f of c.codeFolders) if (!roots.includes(f) && roots.length < 20) roots.push(f);
    next.ceiling = { ...next.ceiling, mountRoots: roots };
  } else if (c.trustProfile === 'strict' && next.trustProfile === 'standard') {
    next.trustProfile = 'strict';
    delete next.dependencyInstallRepos;
  }
}
