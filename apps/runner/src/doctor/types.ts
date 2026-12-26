import type { PreflightCheck, PreflightState } from '@aom/shared';

/** The doctor's text line state, as `line()` printed it: `true` ok, `'warn'`, `false` FAIL. */
export type LegacyOk = boolean | 'warn';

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

export const stateOfLegacy = (ok: LegacyOk): PreflightState =>
  ok === true ? 'ok' : ok === 'warn' ? 'needs_you' : 'failed';

/** The text state of a record state: only `failed` prints FAIL (and sets the exit code). */
export const legacyOkOf = (state: PreflightState): LegacyOk =>
  state === 'ok' ? true : state === 'failed' ? false : 'warn';

/** The text prefix of a line, as doctor always printed it. */
export const prefixOf = (ok: LegacyOk): string => (ok === true ? 'ok  ' : ok === 'warn' ? 'warn' : 'FAIL');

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
