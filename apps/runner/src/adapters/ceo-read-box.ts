import type { ShiftStartInput } from './types.ts';

/**
 * GWP-600: the restricted shift a woken CEO gets when its read box cannot start: the project clones only the box opens are
 * dropped, every other read folder (the organization vaults) stays as a restricted CEO shift has it today. Without the list of
 * clones nothing can be told apart, so every read folder is dropped (fail closed). Pure.
 */
export function ceoReadBoxFallback<T extends Pick<ShiftStartInput, 'readDirs' | 'ceoReadClones'>>(
  input: T,
): T & { ceoReadBox: false } {
  const { ceoReadClones: clones, ...rest } = input;
  const drop = new Set(clones ?? []);
  return {
    ...(rest as T),
    ceoReadBox: false,
    readDirs: clones ? (input.readDirs ?? []).filter((d) => !drop.has(d)) : [],
  };
}

/** Whether this start is a woken CEO shift offered the read box. */
export function isCeoReadBoxShift(
  input: Pick<ShiftStartInput, 'ceoReadBox' | 'kind'> & { agent: { roleKey?: string } },
): boolean {
  return input.ceoReadBox === true && input.kind === 'ceo' && input.agent.roleKey === 'ceo';
}

/** GWP-625: the line a shift that falls back to the restricted profile writes. */
export function warnReadBox(why: string): void {
  process.stderr.write(`WARN CEO read box: ${why}; the shift runs restricted\n`);
}

/**
 * GWP-625: why a harness runtime (opencode, Gemini CLI) cannot give a woken CEO the read box here, or null. The box's shim that
 * limits the shell to aom exists only in the runner's bubblewrap box (Linux), and the box has to start. Pure apart from the probe.
 */
export function harnessReadBoxMissing(o: {
  runtime: string;
  platform: NodeJS.Platform;
  probe: () => { ok: boolean; reason: string } | { ok: boolean; reason?: string };
}): string | null {
  if (o.platform !== 'linux')
    return `${o.runtime}: the read box needs the runner's bubblewrap box (Linux); on this computer the shell cannot be limited to aom by the box`;
  const p = o.probe();
  if (!p.ok) return `${o.runtime}: the runner's harness box cannot start here (${p.reason ?? 'unknown'})`;
  return null;
}
