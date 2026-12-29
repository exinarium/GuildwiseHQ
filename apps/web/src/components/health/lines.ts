import {
  checkIdOf,
  type HealthComputer,
  type HealthSection,
  isQuietState,
  type OrgHealthResponse,
  PREFLIGHT_FIX_IDS,
  type PreflightCheck,
  type PreflightFixId,
  sectionOfRecord,
  worstState,
} from '@aom/shared';
import { OFFLINE_NOTICE_MS } from '../../lib/workstations.ts';
import { codeOverviewLine } from '../settings/code-hosting-words.ts';
import { HEALTH_WORDS } from './words.ts';

export type LineTone = 'ok' | 'waiting' | 'failing' | 'neutral';
export interface HealthFix {
  label: string;
  /** A screen to open; absent: the action is "Check again". */
  to?: string;
}
export interface HealthLine {
  key: string;
  title: string;
  detail: string;
  tone: LineTone;
  section: HealthSection;
  /** Exactly one on a failing or waiting line (unless its check is still running); never on a passing line. */
  fix?: HealthFix;
  /** The line waits for a check that is still running (its detail says "Checking…"). */
  checking?: true;
}

/** The section pages of Settings, in the drawn order (board s-01, p-12). */
export const SECTION_PATH: Record<HealthSection, string> = {
  computers: '/settings/computers',
  ai: '/settings/ai',
  code: '/settings/code',
  tools: '/settings/tools',
  devices: '/settings/devices',
  org: '/settings/org',
};

export const computerAnchor = (id: string) => `/settings/computers#computer-${id}`;

/** The one fix for a record's `fixId` (one table: a new fix id fails to compile until it has a target). */
export function fixFor(fixId: PreflightFixId, computerId: string): HealthFix {
  const table: Record<PreflightFixId, HealthFix> = {
    'connect-code-hosting': { label: 'Connect', to: SECTION_PATH.code },
    'add-ssh-key': { label: 'Connect', to: SECTION_PATH.code },
    'sign-in-ai': { label: 'Sign in', to: SECTION_PATH.ai },
    'install-ai-runtime': { label: 'Sign in', to: SECTION_PATH.ai },
    'create-approval-passkey': { label: 'Fix', to: `/settings/computers/${computerId}/approvals` },
    'trust-approval-passkey': { label: 'Fix', to: `/settings/computers/${computerId}/approvals` },
    'free-disk-space': { label: 'Fix', to: computerAnchor(computerId) },
    'install-wsl2': { label: 'Fix', to: computerAnchor(computerId) },
    'upgrade-to-wsl2': { label: 'Fix', to: computerAnchor(computerId) },
    'turn-on-virtualization': { label: 'Fix', to: computerAnchor(computerId) },
    'turn-on-windows-feature': { label: 'Fix', to: computerAnchor(computerId) },
    'install-pdf-renderer': { label: 'Fix', to: computerAnchor(computerId) },
    'install-yt-dlp': { label: 'Fix', to: computerAnchor(computerId) },
    'userns-bwrap': { label: 'Fix', to: computerAnchor(computerId) },
    'set-up-docker': { label: 'Fix', to: computerAnchor(computerId) },
    'merge-check-unit': { label: 'Fix', to: computerAnchor(computerId) },
  };
  return table[fixId];
}

const KNOWN_FIX: ReadonlySet<string> = new Set(PREFLIGHT_FIX_IDS);
function recordFix(r: PreflightCheck, computerId: string, fallback: HealthFix): HealthFix {
  return r.fixId && KNOWN_FIX.has(r.fixId) ? fixFor(r.fixId as PreflightFixId, computerId) : fallback;
}

/** "2 days", "3 hours", "12 minutes": the buckets of the Computers offline notice. */
export function offlineSpan(lastSeenAt: string | null, now: number): string | null {
  if (!lastSeenAt) return null;
  const ms = now - Date.parse(lastSeenAt);
  if (!(ms >= OFFLINE_NOTICE_MS)) return null;
  const mins = Math.floor(ms / 60_000);
  if (mins < 120) return `${mins} minutes`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)} hours`;
  return `${Math.floor(mins / 1440)} days`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What waits for an offline computer, in one sentence (board s-02). */
export function whatWaits(c: HealthComputer): string {
  const w = c.waiting;
  const releases = w?.places.filter((p) => p.environments.length > 0).length ?? 0;
  if (releases > 0) return `${plural(releases, 'project release waits', 'project releases wait')} for it.`;
  if (w && w.cards.length > 0) return `${plural(w.cards.length, 'card waits', 'cards wait')} for it.`;
  if (w && w.agents.length > 0) return `${plural(w.agents.length, 'agent waits', 'agents wait')} for it.`;
  return 'Nothing waits for it.';
}

export const isOffline = (c: HealthComputer, now: number) =>
  !c.connected && (c.lastSeenAt === null || now - Date.parse(c.lastSeenAt) >= OFFLINE_NOTICE_MS);

/** Linked but never connected yet (a first install between linking and the first start); checked before Offline. */
export const isSettingUp = (c: HealthComputer) => !c.connected && c.lastSeenAt === null;
/** After this long without a first connection the setup line asks to run the setup command again. */
export const SETTING_UP_LATE_MS = 30 * 60_000;
/** Linked at least 30 minutes ago and still never connected. */
export const settingUpLate = (c: HealthComputer, now: number) =>
  !!c.pairedAt && now - Date.parse(c.pairedAt) >= SETTING_UP_LATE_MS;

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** `optional` (off, not set up) is never a problem; a `warning` is shown like a waiting line, never as failing. */
const toneOf = (state: PreflightCheck['state']): LineTone =>
  isQuietState(state) ? 'ok' : state === 'failed' || state === 'needs_you' ? 'failing' : 'waiting';

function since(iso: string, now: number): string {
  const mins = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)} hours ago`;
  return `${Math.floor(mins / 1440)} days ago`;
}

/** The records of one section across the computers that reported, each with its computer. */
function recordsOf(computers: HealthComputer[], section: HealthSection) {
  return computers.flatMap((c) =>
    (c.preflight?.checks ?? [])
      .filter((r) => sectionOfRecord(r.id) === section)
      .map((r) => ({ r, c, checkedAt: c.preflight?.checkedAt ?? '' })),
  );
}

/** The worst record of a list (the first one of the worst state). */
function worstOf<T extends { r: PreflightCheck }>(list: T[]): T | undefined {
  const w = worstState(list.map((x) => x.r.state));
  return list.find((x) => x.r.state === w);
}

/**
 * The lines of Settings "Is everything working?" in the drawn order (boards s-01, s-02): Computer, one line per offline
 * computer and per online computer with a problem, AI account, Code hosting, Tools, Phone and watch, Approval passkey.
 * A failing or waiting line has exactly one fix; a passing or neutral line has none (it opens its section).
 */
export function buildHealthLines(
  data: OrgHealthResponse,
  now: number,
  {
    noAnswer = new Set<string>(),
  }: {
    /** Computers the web stopped waiting for (its own time-out): shown as not answered, not as checking. */
    noAnswer?: ReadonlySet<string>;
  } = {},
): HealthLine[] {
  const lines: HealthLine[] = [];
  const all = data.computers;
  const online = all.filter((c) => c.connected);
  const reporting = online.filter((c) => c.preflight !== null);
  const timedOut = (c: HealthComputer) => c.check.state === 'timed_out' || noAnswer.has(c.id);
  const checking = (c: HealthComputer) => c.check.state === 'checking' && !noAnswer.has(c.id);

  // 1. Computer
  const settingUp = all.filter(isSettingUp);
  if (online.length === 0 && settingUp.length > 0) {
    const names = settingUp.map((c) => c.name);
    const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
    lines.push({
      key: 'computer',
      title: 'Computer',
      detail: `${joinNames(shown)} ${settingUp.length === 1 ? 'is' : 'are'} being set up`,
      tone: 'neutral',
      section: 'computers',
    });
  } else if (online.length === 0) {
    lines.push({
      key: 'computer',
      title: 'Computer',
      detail: 'No computer connected',
      tone: 'failing',
      section: 'computers',
      fix: { label: 'Connect', to: '/settings/computers?add=1' },
    });
  } else {
    const names = online.map((c) => c.name);
    const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
    const sandboxOk =
      online.length === 1 &&
      (online[0]?.preflight?.checks.some((r) => checkIdOf(r.id) === 'sandbox' && r.state === 'ok') ?? false);
    lines.push({
      key: 'computer',
      title: 'Computer',
      detail: sandboxOk ? `${names[0]} online, private space ready` : `${joinNames(shown)} online`,
      tone: 'ok',
      section: 'computers',
    });
  }

  // 2. Offline computers
  for (const c of all) {
    if (isSettingUp(c)) {
      // Being set up: neutral (no fix) for 30 minutes after linking, then waiting with one fix
      lines.push(
        settingUpLate(c, now)
          ? {
              key: `setting-up-${c.id}`,
              title: c.name,
              detail: `${HEALTH_WORDS.settingUp} ${HEALTH_WORDS.settingUpLate}`,
              tone: 'waiting',
              section: 'computers',
              fix: { label: 'Fix', to: computerAnchor(c.id) },
            }
          : {
              key: `setting-up-${c.id}`,
              title: c.name,
              detail: HEALTH_WORDS.settingUp,
              tone: 'neutral',
              section: 'computers',
            },
      );
      continue;
    }
    if (!isOffline(c, now)) continue;
    const span = offlineSpan(c.lastSeenAt, now);
    lines.push({
      key: `offline-${c.id}`,
      title: c.name,
      detail: span ? `Offline for ${span}. ${whatWaits(c)}` : `Offline. ${whatWaits(c)}`,
      tone: 'failing',
      section: 'computers',
      fix: { label: 'Fix', to: computerAnchor(c.id) },
    });
  }

  // 3. Online computers that cannot report, did not answer, or have a computers-section check that is not ok
  for (const c of online) {
    if (c.preflightSupport === 'unsupported') {
      lines.push({
        key: `computer-${c.id}`,
        title: c.name,
        detail: `${c.name} cannot report its checks yet. Update Guildwise on it.`,
        tone: 'waiting',
        section: 'computers',
        fix: { label: 'Update', to: computerAnchor(c.id) },
      });
      continue;
    }
    if (timedOut(c)) {
      lines.push({
        key: `computer-${c.id}`,
        title: c.name,
        detail: `${c.name} did not answer. Check again.`,
        tone: 'waiting',
        section: 'computers',
        fix: { label: 'Check again' },
      });
      continue;
    }
    if (!c.preflight) {
      lines.push({
        key: `computer-${c.id}`,
        title: c.name,
        detail: 'Checking…',
        tone: 'waiting',
        section: 'computers',
        checking: true,
      });
      continue;
    }
    const bad = worstOf(
      c.preflight.checks
        .filter((r) => sectionOfRecord(r.id) === 'computers' && !isQuietState(r.state))
        .map((r) => ({ r })),
    );
    if (!bad) continue;
    const tone = toneOf(bad.r.state);
    lines.push({
      key: `computer-${c.id}`,
      title: c.name,
      detail: checking(c) && tone === 'waiting' ? 'Checking…' : bad.r.detail,
      tone,
      section: 'computers',
      ...(checking(c) && tone === 'waiting'
        ? { checking: true as const }
        : { fix: recordFix(bad.r, c.id, { label: 'Fix', to: computerAnchor(c.id) }) }),
    });
  }

  // 4–6. AI account, Code hosting, Tools: from the records of the computers that reported
  const sectionLine = (
    key: string,
    title: string,
    section: HealthSection,
    okDetail: (list: ReturnType<typeof recordsOf>) => string,
    emptyDetail: string,
    emptyFix: HealthFix | undefined,
    badDetail: (r: PreflightCheck) => string,
    badFix: HealthFix,
  ) => {
    const list = recordsOf(reporting, section);
    if (online.length === 0 || list.length === 0) {
      const waiting = online.some(checking) || (online.length > 0 && reporting.length < online.length);
      lines.push(
        waiting
          ? { key, title, detail: 'Checking…', tone: 'waiting', section, checking: true }
          : {
              key,
              title,
              detail: emptyDetail,
              tone: emptyFix ? 'failing' : 'neutral',
              section,
              ...(emptyFix ? { fix: emptyFix } : {}),
            },
      );
      return;
    }
    const bad = worstOf(list.filter((x) => !isQuietState(x.r.state)));
    if (!bad) {
      lines.push({ key, title, detail: okDetail(list), tone: 'ok', section });
      return;
    }
    const tone = toneOf(bad.r.state);
    if (tone === 'waiting' && checking(bad.c)) {
      lines.push({ key, title, detail: 'Checking…', tone, section, checking: true });
      return;
    }
    lines.push({
      key,
      title,
      detail: badDetail(bad.r),
      tone,
      section,
      fix: recordFix(bad.r, bad.c.id, badFix),
    });
  };

  sectionLine(
    'ai',
    'AI account',
    'ai',
    (list) => {
      const signIn = list.find((x) => checkIdOf(x.r.id) === 'ai-runtime-sign-in');
      return signIn ? `${signIn.r.title} signed in` : 'Signed in';
    },
    'Not signed in',
    { label: 'Sign in', to: SECTION_PATH.ai },
    (r) => (r.state === 'needs_you' ? 'Not signed in' : r.detail),
    { label: 'Sign in', to: SECTION_PATH.ai },
  );
  sectionLine(
    'code',
    'Code hosting',
    'code',
    (list) => {
      const host = list.find((x) => checkIdOf(x.r.id) === 'git-host-sign-in') ?? list[0];
      return `${host?.r.detail.replace(/\.$/, '') || 'Connected'}, checked ${since(host?.checkedAt ?? new Date(now).toISOString(), now)}`;
    },
    'Not connected',
    { label: 'Connect', to: SECTION_PATH.code },
    (r) => codeOverviewLine(r.state),
    { label: 'Connect', to: SECTION_PATH.code },
  );
  sectionLine(
    'tools',
    'Tools',
    'tools',
    () => 'All tools your projects need are installed',
    'Installed when a project needs them',
    undefined,
    (r) => r.detail,
    { label: 'Fix', to: SECTION_PATH.tools },
  );

  // 7. Phone and watch: server facts, not a computer check
  const { phones, watches } = data.devices;
  if (phones > 0 && watches > 0)
    lines.push({
      key: 'devices',
      title: 'Phone and watch',
      detail: 'Phone and watch get approvals',
      tone: 'ok',
      section: 'devices',
    });
  else if (phones > 0)
    lines.push({
      key: 'devices',
      title: 'Phone and watch',
      detail: 'Phone connected, no watch',
      tone: 'ok',
      section: 'devices',
    });
  else
    lines.push({
      key: 'devices',
      title: 'Phone and watch',
      detail: 'No phone yet. Decisions wait until you are at a computer.',
      tone: 'waiting',
      section: 'devices',
      fix: { label: 'Add', to: SECTION_PATH.devices },
    });

  // 8. Approval passkey
  const passkeys = recordsOf(reporting, 'devices').filter((x) => checkIdOf(x.r.id) === 'approval-passkey');
  const okKey = passkeys.find((x) => x.r.state === 'ok');
  const badKey = worstOf(passkeys.filter((x) => !isQuietState(x.r.state)));
  if (online.length === 0 || passkeys.length === 0) {
    const waits = online.length > 0 && reporting.length < online.length;
    lines.push({
      key: 'passkey',
      title: 'Approval passkey',
      detail: waits ? 'Checking…' : 'Created when you connect a computer',
      tone: waits ? 'waiting' : 'neutral',
      section: 'devices',
      ...(waits ? { checking: true as const } : {}),
    });
  } else if (okKey && !badKey)
    lines.push({
      key: 'passkey',
      title: 'Approval passkey',
      detail: `Created on ${okKey.c.name}`,
      tone: 'ok',
      section: 'devices',
    });
  else if (badKey)
    lines.push({
      key: 'passkey',
      title: 'Approval passkey',
      detail: badKey.r.detail,
      tone: toneOf(badKey.r.state),
      section: 'devices',
      fix: recordFix(badKey.r, badKey.c.id, {
        label: 'Fix',
        to: `/settings/computers/${badKey.c.id}/approvals`,
      }),
    });

  return lines;
}
