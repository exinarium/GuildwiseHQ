import {
  FORGE_LABELS,
  type ForgeKind,
  type InstallerOs,
  type InvolvementLevel,
  type SetupHub,
  type SetupHubStep,
  type SetupHubStepId,
  type SetupHubValues,
} from '@aom/shared';

/** A computer serving the organization, with the facts the hub reads (never sent as they are). */
export interface HubComputer {
  id: string;
  name: string;
  userId: string;
  connected: boolean;
  /** Raw `workstations.runtimes`; only whitelisted labels are copied out. */
  runtimes: unknown[];
  /** Raw `workstations.git_connections`; only whitelisted labels are copied out. */
  gitConnections: unknown[];
}

export interface SetupHubFacts {
  /** Computers serving the organization: the viewer's own first, then connected, then last seen. */
  computers: HubComputer[];
  /** Doctor checks that passed during the install of `computers[0]`; null when it was paired without the installer. */
  checksPassed: number | null;
  /** The viewer's latest installer session (recent ones only). */
  installer: {
    state: 'waiting' | 'running' | 'paired' | 'checking' | 'done' | 'expired';
    failed: boolean;
    /** The last failed step's detail. */
    detail: string | null;
    computerName: string | null;
  } | null;
  project: { name: string; key: string } | null;
  agentsHired: number;
  /** The old way: a project repository (`owner/name` and its host). */
  repository: { host: string; fullName: string } | null;
  /** Code kept on a computer (no git host): the name of the computer that holds it. */
  localCodeOn?: string | null;
  /** The viewer's push subscription labels. */
  devices: string[];
  pushEnabled: boolean;
  /** The Owner's level and whether they chose it; left out for everyone else (no step). */
  involvement?: { level: InvolvementLevel; chosen: boolean };
  /** The systems the desktop app is offered for; absent or empty: the computer step shows the terminal installer. */
  desktopSystems?: InstallerOs[];
}

export interface HubViewer {
  userId: string;
  manager: boolean;
  business: boolean;
  /** This person was already shown the setup hub once (`users.setup_start_seen_at`): `/` no longer sends them there. */
  startSeen?: boolean;
}

const AI_LABEL: Record<string, string> = {
  'claude-code': 'Claude',
  codex: 'ChatGPT',
  'gemini-cli': 'Gemini',
};

export const HUB_LINKS: Record<SetupHubStepId, string> = {
  computer: '/settings/computers?add=1',
  ai: '/integrations?focus=claude-code',
  code: '/integrations?focus=github',
  project: '/new',
  involvement: '/start/involvement',
  devices: '/settings/devices',
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const clip = (v: string | undefined, n: number): string | undefined => (v === undefined ? v : v.slice(0, n));
type Obj = Record<string, unknown>;
const objs = (a: unknown[]): Obj[] => a.filter((x): x is Obj => !!x && typeof x === 'object');

function hostLabel(host: string): string {
  const h = host.toLowerCase();
  if (h.includes('github')) return FORGE_LABELS.github;
  if (h.includes('gitlab')) return FORGE_LABELS.gitlab;
  if (h.includes('bitbucket')) return FORGE_LABELS['bitbucket-cloud'];
  if (h.includes('dev.azure') || h.includes('visualstudio')) return FORGE_LABELS['azure-devops'];
  return FORGE_LABELS.git;
}

function computerStep(f: SetupHubFacts): Omit<SetupHubStep, 'id' | 'optional' | 'actionable' | 'link'> {
  const c = f.computers[0];
  if (c) {
    const values: SetupHubValues = { computerName: clip(c.name, 200), computerOnline: c.connected };
    if (f.checksPassed !== null) values.checksPassed = f.checksPassed;
    return { state: 'done', reason: null, values };
  }
  const i = f.installer;
  const name = clip(i?.computerName ?? undefined, 200);
  if (i && (i.state === 'running' || i.state === 'paired' || i.state === 'checking')) {
    return { state: 'waiting', reason: 'installer_running', values: name ? { computerName: name } : {} };
  }
  if (i && i.state === 'done' && i.failed) {
    const values: SetupHubValues = {};
    if (name) values.computerName = name;
    if (i.detail) values.detail = clip(i.detail, 400);
    return { state: 'failed', reason: 'installer_failed', values };
  }
  return { state: 'todo', reason: null, values: {} };
}

function aiStep(
  f: SetupHubFacts,
  viewer: HubViewer,
): Omit<SetupHubStep, 'id' | 'optional' | 'actionable' | 'link'> {
  let expired: { c: HubComputer; label: string } | null = null;
  for (const c of f.computers) {
    for (const r of objs(c.runtimes)) {
      const id = str(r.id);
      if (!id) continue;
      const label = AI_LABEL[id];
      const usable = r.available === true || (r.usage === 'limited' && r.auth !== 'expired');
      if (usable && label) {
        const values: SetupHubValues = { provider: label, computerName: clip(c.name, 200) };
        if (c.userId === viewer.userId && id === 'claude-code' && Array.isArray(r.accounts)) {
          const main = objs(r.accounts).find((a) => a.main === true);
          const email = str(main?.email);
          if (email) values.account = clip(email, 200);
        }
        return { state: 'done', reason: null, values };
      }
      if (label && r.auth === 'expired' && !expired) expired = { c, label };
    }
  }
  if (expired) {
    return {
      state: 'failed',
      reason: 'signin_expired',
      values: { provider: expired.label, computerName: clip(expired.c.name, 200) },
    };
  }
  return { state: 'todo', reason: null, values: {} };
}

function codeStep(
  f: SetupHubFacts,
  viewer: HubViewer,
): Omit<SetupHubStep, 'id' | 'optional' | 'actionable' | 'link'> {
  let problem: { provider: string; refused: boolean; detail?: string } | null = null;
  for (const c of f.computers) {
    for (const g of objs(c.gitConnections)) {
      const provider = FORGE_LABELS[g.provider as ForgeKind] ?? undefined;
      if (!provider) continue;
      if (g.state === 'connected') {
        const values: SetupHubValues = { provider, computerName: clip(c.name, 200) };
        const account = str(g.account);
        if (account && c.userId === viewer.userId) values.account = clip(account, 200);
        if (f.repository) values.repository = clip(f.repository.fullName, 400);
        return { state: 'done', reason: null, values };
      }
      if (!problem && (g.problem === 'token_refused' || g.problem === 'unreachable')) {
        problem = { provider, refused: g.problem === 'token_refused', detail: clip(str(g.detail), 400) };
      }
    }
  }
  if (f.repository) {
    return {
      state: 'done',
      reason: null,
      values: { provider: hostLabel(f.repository.host), repository: clip(f.repository.fullName, 400) },
    };
  }
  if (f.localCodeOn)
    return { state: 'done', reason: null, values: { computerName: clip(f.localCodeOn, 200) } };
  if (problem) {
    const values: SetupHubValues = { provider: problem.provider };
    if (problem.detail) values.detail = problem.detail;
    return { state: 'failed', reason: problem.refused ? 'git_refused' : 'git_unreachable', values };
  }
  return { state: 'todo', reason: null, values: {} };
}

/**
 * The setup hub for the facts. Pure. Values are labels only (names, account labels), copied field by field from the
 * facts; the AI e-mail and the git account go only to the owner of the computer they are on.
 */
export function buildSetupHub(f: SetupHubFacts, viewer: HubViewer): SetupHub {
  const steps: SetupHubStep[] = [];
  const add = (
    id: SetupHubStepId,
    s: Omit<SetupHubStep, 'id' | 'optional' | 'actionable' | 'link'>,
    opts: { optional?: boolean; actionable?: boolean } = {},
  ) => {
    const actionable = opts.actionable ?? true;
    steps.push({
      id,
      optional: opts.optional ?? false,
      actionable,
      link: actionable ? HUB_LINKS[id] : null,
      ...s,
    });
  };
  add('computer', computerStep(f));
  add('ai', aiStep(f, viewer));
  // Business organizations may work without a repository, so the code step never holds them up.
  add('code', codeStep(f, viewer), { optional: viewer.business });
  add(
    'project',
    f.project
      ? {
          state: 'done',
          reason: null,
          values: {
            projectName: clip(f.project.name, 200),
            projectKey: clip(f.project.key, 20),
            agentsHired: f.agentsHired,
          },
        }
      : { state: 'todo', reason: null, values: {} },
    { actionable: viewer.manager },
  );
  if (f.involvement) {
    add(
      'involvement',
      f.involvement.chosen
        ? { state: 'done', reason: null, values: { involvementLevel: f.involvement.level } }
        : { state: 'todo', reason: null, values: {} },
      { optional: true },
    );
  }
  if (f.pushEnabled) {
    const devices = f.devices
      .map((d) => d.trim())
      .filter(Boolean)
      .slice(0, 3)
      .map((d) => d.slice(0, 120));
    add(
      'devices',
      f.devices.length > 0
        ? { state: 'done', reason: null, values: devices.length ? { devices } : {} }
        : { state: 'todo', reason: null, values: {} },
      { optional: true },
    );
  }
  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.state === 'done').length;
  const allRequiredDone = doneCount === required.length;
  const resumeAt =
    required.find((s) => s.state !== 'done')?.id ??
    steps.find((s) => s.optional && s.state !== 'done')?.id ??
    null;
  const projectDone = steps.find((s) => s.id === 'project')?.state === 'done';
  return {
    steps,
    doneCount,
    requiredCount: required.length,
    allRequiredDone,
    resumeAt,
    landOnStart: !viewer.startSeen && !allRequiredDone && !projectDone,
    desktopSystems: f.desktopSystems ?? [],
  };
}
