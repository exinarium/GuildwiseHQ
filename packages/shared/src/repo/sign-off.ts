import { z } from 'zod';

/**
 * "Sign off commits (DCO)": when on for a repository, every commit the runner or an agent makes there ends with
 * `Signed-off-by: <commit identity name> <email>`. A project value (default off) with a per-repository override.
 */

/** Override per repository: null = inherit the project value. */
export const SignOffOverrideSchema = z.boolean().nullable();

/** The value in effect for a repository: its override when set, otherwise the project value. */
export const effectiveSignOff = (project: boolean, override: boolean | null | undefined): boolean =>
  override ?? project;

export const SetSignOffRequestSchema = z.object({ signOff: z.boolean() });
export type SetSignOffRequest = z.infer<typeof SetSignOffRequestSchema>;

/** Runner capability: it adds the sign-off to the commits it makes when the plan asks for it. */
export const SIGN_OFF_CAPABILITY = 'sign-off:1';

export const SIGN_OFF_RUNNER_TOO_OLD_MESSAGE =
  'This repository signs off its commits, and the Guildwise app on the computer that would do it is too old to add the sign-off. Update the Guildwise app and try again; nothing was committed or pushed without it.';

/** Per repository: the override, the value in effect and whether the clone asks for a sign-off (the hint). */
export const SignOffRepoRowSchema = z.object({
  repoId: z.uuid(),
  repoName: z.string(),
  override: SignOffOverrideSchema,
  effective: z.boolean(),
  /** The runner found a DCO requirement in a clone (for example a DCO workflow); null: none seen. */
  detected: z.object({ reason: z.string() }).nullable(),
});
export type SignOffRepoRow = z.infer<typeof SignOffRepoRowSchema>;

/** Whether the plan signs the commits of the repository with this normalized remote URL. */
export const signOffInPlan = (
  signOff: ReadonlyArray<string> | undefined | null,
  remoteUrlNormalized: string | null | undefined,
): boolean => {
  if (!remoteUrlNormalized || !signOff) return false;
  const want = remoteUrlNormalized.toLowerCase();
  return signOff.some((u) => u.toLowerCase() === want);
};
