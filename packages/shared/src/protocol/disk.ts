import { z } from 'zod';

/**
 * Low disk space on a workstation: below the warning limit its owner gets one Desk item per episode; below the stop limit
 * the runner starts no new shift (running shifts go on). The margins keep a level from flapping: the warning clears at
 * warn + 2 GiB, starts resume at stop + 1 GiB. The runner's 1 GB / 512 MB hard floor (`diskProblem`) stays below these.
 */
export const GIB = 1024 ** 3;
export const DEFAULT_DISK_WARN_GB = 15;
export const DEFAULT_DISK_STOP_GB = 5;
export const DEFAULT_DISK_WARN_BYTES = DEFAULT_DISK_WARN_GB * GIB;
export const DEFAULT_DISK_STOP_BYTES = DEFAULT_DISK_STOP_GB * GIB;
export const DISK_WARN_MARGIN_BYTES = 2 * GIB;
export const DISK_STOP_MARGIN_BYTES = 1 * GIB;
/** Smallest stop limit (the hard floor) and largest warning limit an owner may choose, in GB. */
export const MIN_DISK_LIMIT_GB = 1;
export const MAX_DISK_LIMIT_GB = 10000;

/** Server announces in `welcome.features`: it accepts `disk.status` and sends `welcome.diskLimits` / `disk.limits`. */
export const DISK_GUARD_FEATURE = 'disk-guard:1';
/** Runner announces in `hello.capabilities`: it applies disk limits and sends `disk.status`. */
export const DISK_GUARD_CAPABILITY = 'disk-guard:1';

/** "3.5 GB" (binary units, as `df -h` shows them). */
export function formatDiskGb(bytes: number): string {
  const gb = bytes / GIB;
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1).replace(/\.0$/, '')} GB`;
}

/**
 * Why a pair of limits (in GB) cannot be used, or null when it can. The same text on the server, in Settings and in the
 * runner (a hand-edited config.json).
 */
export function validateDiskLimitsGb(warnGb: unknown, stopGb: unknown): string | null {
  for (const v of [warnGb, stopGb]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 'Limits must be numbers of at least 1 GB.';
    if (v < MIN_DISK_LIMIT_GB) return 'Limits must be numbers of at least 1 GB.';
    if (v > MAX_DISK_LIMIT_GB) return `Limits must be at most ${MAX_DISK_LIMIT_GB} GB.`;
  }
  if ((stopGb as number) >= (warnGb as number))
    return `The stop limit (${stopGb} GB) must be lower than the warning limit (${warnGb} GB).`;
  return null;
}

/** Rounds a chosen limit to half a GB. */
export const roundDiskGb = (gb: number): number => Math.round(gb * 2) / 2;

export const DiskUsageCategorySchema = z.enum([
  'card_folders',
  'agent_folders',
  'caches',
  'docker',
  'other_runner_data',
]);
export type DiskUsageCategory = z.infer<typeof DiskUsageCategorySchema>;

export const DISK_USAGE_LABEL: Record<DiskUsageCategory, string> = {
  card_folders: 'card folders',
  agent_folders: 'agent folders',
  caches: 'caches',
  docker: 'Docker',
  other_runner_data: 'other data of the Guildwise app',
};

export const DiskBreakdownItemSchema = z.object({
  category: DiskUsageCategorySchema,
  bytes: z.number().int().nonnegative(),
  /** Docker data on another drive: listed, but not part of what fills this drive. */
  elsewhere: z.boolean().optional(),
});
export type DiskBreakdownItem = z.infer<typeof DiskBreakdownItemSchema>;

export const DiskBreakdownSchema = z.object({
  state: z.enum(['pending', 'complete', 'partial', 'failed']),
  measuredAt: z.iso.datetime().optional(),
  /** Largest first. */
  items: z.array(DiskBreakdownItemSchema).max(10),
  /** What could not be measured (partial / failed). */
  note: z.string().max(300).optional(),
});
export type DiskBreakdown = z.infer<typeof DiskBreakdownSchema>;

/** The owner's per-workstation choice in bytes; null: not chosen (the runner's config or the default applies). */
export const DiskLimitsWireSchema = z.object({
  warnBytes: z.number().int().positive().nullable(),
  stopBytes: z.number().int().positive().nullable(),
});
export type DiskLimitsWire = z.infer<typeof DiskLimitsWireSchema>;

export const DiskLevelSchema = z.enum(['ok', 'warning', 'stop', 'unknown']);
export type DiskLevelWire = z.infer<typeof DiskLevelSchema>;
export const DiskLimitSourceSchema = z.enum(['workstation_setting', 'runner_config', 'default']);
export type DiskLimitSource = z.infer<typeof DiskLimitSourceSchema>;

/** The payload of `disk.status` (runner to server). */
export const DiskStatusPayloadSchema = z.object({
  level: DiskLevelSchema,
  /** True while the runner starts no new shift because of low disk. */
  hold: z.boolean(),
  path: z.string().max(1000),
  freeBytes: z.number().int().nonnegative().nullable(),
  totalBytes: z.number().int().nonnegative().nullable(),
  measuredAt: z.iso.datetime().nullable(),
  readingError: z.string().max(300).optional(),
  warnBytes: z.number().int().positive(),
  stopBytes: z.number().int().positive(),
  /** warn + margin: the warning clears above this. */
  warnClearBytes: z.number().int().positive(),
  /** stop + margin: starts resume above this. */
  resumeBytes: z.number().int().positive(),
  limitSource: DiskLimitSourceSchema,
  breakdown: DiskBreakdownSchema.optional(),
});
export type DiskStatusPayload = z.infer<typeof DiskStatusPayloadSchema>;
