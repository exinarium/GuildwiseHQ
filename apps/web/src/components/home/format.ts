import type { HomeSummary } from '@aom/shared';
import { HOME_WORDS } from './words.ts';

/** `Good morning` before 12:00, `Good afternoon` before 18:00, else `Good evening`. */
export function greetingFor(hour: number): string {
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return HOME_WORDS.goodEvening;
}

/** `Tuesday 15 December`. */
export const homeDate = (d: Date): string =>
  d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

export const firstName = (displayName: string | null | undefined): string =>
  (displayName ?? '').trim().split(/\s+/)[0] ?? '';

/** A waiting item's title on a banner chip: at most 34 characters, cut with `…`. */
export const chipTitle = (t: string): string => (t.length > 34 ? `${t.slice(0, 33)}…` : t);

export const needsYouLabel = (n: number): string => (n === 1 ? 'thing needs you' : 'things need you');

/** The verb of Live now's sub-line for a stage. */
export const stageVerb = (stage: string | null | undefined): string =>
  (stage && HOME_WORDS.verbs[stage]) || HOME_WORDS.worksOnIt;

/** `HH:MM` in the viewer's time, 24 h. */
export const hhmm = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

export interface Tile {
  value: string;
  sub: string;
}

export function agentsTile(a: HomeSummary['agents']): Tile {
  if (a.total === 0) return { value: '0', sub: 'Hire a team with your first project' };
  const value = `${a.working} of ${a.total}`;
  if (a.working === 0) return { value, sub: HOME_WORDS.nobodyWorking };
  return { value, sub: a.workingNames.join(', ') + (a.working > a.workingNames.length ? '…' : '') };
}

/** Never `0%`: a share only when one is reported, else `Not used yet` or `In use`. */
export function aiPlanTile(p: HomeSummary['aiPlan']): Tile {
  const pct = p.share === null ? null : Math.round(p.share * 100);
  const value =
    pct !== null && pct > 0 ? `${pct}% used` : p.usedToday ? HOME_WORDS.aiPlanInUse : 'Not used yet';
  const sub = (p.provider ?? '') + (p.resetsAt ? ` · resets ${hhmm(p.resetsAt)}` : '');
  return { value, sub };
}

export function computersTile(c: HomeSummary['computers']): Tile {
  if (c.total === 0) return { value: 'None yet', sub: 'Connect one to start' };
  if (c.total === 1 && c.online === 1) return { value: '1 online', sub: c.onlyName ?? '' };
  // linked but never connected yet (first install still running): being set up, not offline
  const settingUp = c.settingUp ?? 0;
  if (c.total === 1 && settingUp === 1) return { value: HOME_WORDS.beingSetUp, sub: c.onlyName ?? '' };
  const value = `${c.online} of ${c.total} online`;
  const offline = c.total - c.online - settingUp;
  if (offline === 0 && settingUp > 0)
    return {
      value,
      sub:
        settingUp === 1
          ? HOME_WORDS.oneBeingSetUp(c.settingUpNames?.[0] ?? '')
          : HOME_WORDS.computersBeingSetUp(settingUp),
    };
  if (offline === 0) return { value, sub: HOME_WORDS.allOnline };
  if (offline === 1) return { value, sub: `${c.offlineNames[0] ?? ''} is offline` };
  return { value, sub: HOME_WORDS.computersOffline(offline) };
}

export function cardsTile(c: HomeSummary['cardsDone']): Tile {
  const value = String(c.thisWeek);
  if (c.thisWeek === 0 && c.lastWeek === 0) {
    if (c.firstOpenStage) return { value, sub: `First card is in ${c.firstOpenStage.toLowerCase()}` };
  }
  const d = c.thisWeek - c.lastWeek;
  if (d > 0) return { value, sub: `${d} more than last week` };
  if (d < 0) return { value, sub: HOME_WORDS.fewerThanLastWeek(-d) };
  if (c.thisWeek === 0 && !c.firstOpenStage) return { value, sub: HOME_WORDS.noCardsYet };
  return { value, sub: HOME_WORDS.sameAsLastWeek };
}
