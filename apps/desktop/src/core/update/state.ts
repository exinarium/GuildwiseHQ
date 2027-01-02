import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DESKTOP_FILE_KINDS } from '@aom/shared';
import { z } from 'zod';

/** `<userData>/update-state.json`: what the updater remembers across restarts. */
export const UpdateStateSchema = z.object({
  lastCheckedAt: z.string().nullable().default(null),
  ready: z
    .object({
      version: z.string(),
      path: z.string(),
      sha256: z.string(),
      since: z.string(),
      /** The manifest's kind of the file, so the gate can run again just before install. */
      kind: z.enum(DESKTOP_FILE_KINDS).optional(),
    })
    .nullable()
    .default(null),
  applying: z.object({ from: z.string(), to: z.string() }).nullable().default(null),
  appliedAt: z.object({ version: z.string(), at: z.string() }).nullable().default(null),
  /** A refused version, by its sha256: not tried again until the manifest names a different file. */
  refused: z.object({ version: z.string(), sha256: z.string(), reason: z.string() }).nullable().default(null),
  failed: z.object({ version: z.string(), reason: z.string() }).nullable().default(null),
});
export type UpdateState = z.infer<typeof UpdateStateSchema>;

export const emptyUpdateState = (): UpdateState => UpdateStateSchema.parse({});

export const updateStatePath = (userData: string): string => join(userData, 'update-state.json');

export async function readUpdateState(userData: string): Promise<UpdateState> {
  try {
    const parsed = UpdateStateSchema.safeParse(JSON.parse(await readFile(updateStatePath(userData), 'utf8')));
    return parsed.success ? parsed.data : emptyUpdateState();
  } catch {
    return emptyUpdateState();
  }
}

/** Written to a temporary file and renamed, so a crash never leaves half a file. */
export async function writeUpdateState(userData: string, state: UpdateState): Promise<void> {
  const path = updateStatePath(userData);
  await writeFile(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** After a restart: an update that was being applied either is the running version now, or it failed. */
export function settleAfterStart(state: UpdateState, running: string, now: Date): UpdateState {
  if (!state.applying) return state;
  if (state.applying.to === running)
    return {
      ...state,
      applying: null,
      ready: null,
      failed: null,
      appliedAt: { version: running, at: now.toISOString() },
    };
  return { ...state, applying: null, failed: { version: state.applying.to, reason: 'not_applied' } };
}

/**
 * What the updates folder no longer needs once the app has started: every entry except the folder of a ready update
 * (old version folders, macOS extracted `app-*` bundles and `backup.app`). Nothing while an update is being applied.
 */
export function staleUpdateEntries(entries: readonly string[], state: UpdateState): string[] {
  if (state.applying) return [];
  const keep = state.ready ? basename(dirname(state.ready.path)) : null;
  return entries.filter((e) => e !== keep);
}
