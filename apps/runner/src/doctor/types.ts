import type { PreflightCheck, PreflightState } from '@aom/shared';

/** The doctor's text line state, as `line()` printed it: `true` ok, `'warn'`, `'off'` (optional), `false` FAIL. */
export type LegacyOk = boolean | 'warn' | 'off';

/** One printed doctor line. */
export interface TextLine {
  ok: LegacyOk;
  name: string;
  detail: string;
}

/** One check: the public record and the text lines it prints (at least one). */
export interface Evaluated {
  record: PreflightCheck;
  lines: TextLine[];
}

/**
 * The record state of a text line. A warning is "Needs you" only when it carries a fix the person can use; without one
 * it is a `warning` (shown, never "Needs you"). `'off'` is `optional`: switched off or not set up, never a problem.
 */
export const stateOfLegacy = (ok: LegacyOk, fixId?: string): PreflightState => {
  if (ok === true) return 'ok';
  if (ok === false) return 'failed';
  if (ok === 'off') return 'optional';
  return fixId ? 'needs_you' : 'warning';
};

/** The text state of a record state: only `failed` prints FAIL (and sets the exit code). */
export const legacyOkOf = (state: PreflightState): LegacyOk => {
  if (state === 'ok') return true;
  if (state === 'failed') return false;
  if (state === 'optional') return 'off';
  return 'warn';
};

/** The text prefix of a line, as doctor always printed it; `off ` for an optional line. */
export const prefixOf = (ok: LegacyOk): string =>
  ok === true ? 'ok  ' : ok === 'warn' ? 'warn' : ok === 'off' ? 'off ' : 'FAIL';

/** A record of a new check with its one text line. */
export function single(
  id: string,
  title: string,
  lineName: string,
  state: PreflightState,
  detail: string,
  fixId?: string,
): Evaluated {
  return {
    record: { id, title, detail, state, ...(fixId ? { fixId } : {}) },
    lines: [{ ok: legacyOkOf(state), name: lineName, detail }],
  };
}
