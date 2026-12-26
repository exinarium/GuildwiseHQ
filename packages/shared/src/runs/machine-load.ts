import { z } from 'zod';

/** One group of processes in a machine load snapshot: a shift, the runner's own handoff checks, or everything else. */
export const BusyShiftSchema = z.object({
  /** "GWP-739 tester", "handoff checks (runner)", "other". */
  label: z.string().max(80),
  cardRef: z.string().max(40).optional(),
  role: z.string().max(40).optional(),
  /** Share of the whole machine's processor time in the sample (percent, 0..100). */
  cpuPct: z.number().min(0).max(100),
  procs: z.number().int().min(0),
});
export type BusyShift = z.infer<typeof BusyShiftSchema>;

/** The machine load at a handoff check timeout (GWP-744). */
export const MachineLoadSchema = z.object({
  /** ISO time of the sample. */
  at: z.string().max(40),
  load1: z.number().min(0),
  load5: z.number().min(0),
  load15: z.number().min(0),
  cores: z.number().int().min(1),
  /** factor x cores. */
  threshold: z.number().min(0),
  /** max(load1, load5) > threshold. */
  overloaded: z.boolean(),
  /** The top 5 groups by share, then "other" when it used any. */
  busiest: z.array(BusyShiftSchema).max(6).default([]),
});
export type MachineLoad = z.infer<typeof MachineLoadSchema>;

/** The machine load of a timed-out check row: at the first timeout and, when the retry also timed out, at the retry's. */
export const CheckLoadSchema = z.object({
  first: MachineLoadSchema,
  retry: MachineLoadSchema.optional(),
  /** How long the retry waited for the load to drop (ms). */
  waitedMs: z.number().int().min(0).optional(),
});
export type CheckLoad = z.infer<typeof CheckLoadSchema>;

const num = (n: number) => (n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** "load 112 on 16 cores (5 min: 98)". */
export function machineLoadLine(m: MachineLoad): string {
  return `load ${num(m.load1)} on ${plural(m.cores, 'core')} (5 min: ${num(m.load5)})`;
}

/** "GWP-739 tester (85%, 112 processes), other (3%)" ('' without a list); `max` limits how many are named. */
export function busiestLine(m: MachineLoad, max = 6): string {
  return m.busiest
    .slice(0, max)
    .map(
      (b) =>
        `${b.label} (${Math.round(b.cpuPct)}%${b.procs > 1 ? `, ${b.procs} processes` : ''})`,
    )
    .join(', ');
}

/** The row's last snapshot (the retry's, else the first). */
export function finalLoad(c: { load?: CheckLoad | undefined }): MachineLoad | undefined {
  return c.load ? (c.load.retry ?? c.load.first) : undefined;
}

/** A timeout row whose last timeout happened while the machine was overloaded. */
export function overloadedTimeout(c: { status: string; load?: CheckLoad | undefined }): boolean {
  return c.status === 'timeout' && finalLoad(c)?.overloaded === true;
}

/** A row that passed on its retry after the first run timed out while the machine was overloaded. */
export function passedAfterOverload(c: { status: string; load?: CheckLoad | undefined }): boolean {
  return c.status === 'passed' && c.load?.first.overloaded === true;
}

/** "The machine was overloaded: load 112 on 16 cores (5 min: 98). Busiest shifts: GWP-739 tester (85%), ...". */
export function overloadedText(m: MachineLoad): string {
  const busy = busiestLine(m);
  return `The machine was overloaded: ${machineLoadLine(m)}.${busy ? ` Busiest shifts: ${busy}.` : ''}`;
}

/** "Machine load at the timeout: load 9 on 16 cores (5 min: 8). Busiest shifts: ...". */
export function loadAtTimeoutText(m: MachineLoad): string {
  const busy = busiestLine(m);
  return `Machine load at the timeout: ${machineLoadLine(m)}.${busy ? ` Busiest shifts: ${busy}.` : ''}`;
}
