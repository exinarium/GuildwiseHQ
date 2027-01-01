/**
 * The numeric id of a GitHub repository (`gh api repos/OWNER/NAME --jq .id`); undefined when gh fails or prints no
 * number. The id is optional everywhere: its lookup is never a reason to fail.
 */
export async function ghRepoId(
  gh: (args: string[]) => Promise<{ exitCode?: number | undefined; stdout?: unknown }>,
  fullName: string,
): Promise<number | undefined> {
  try {
    const r = await gh(['api', `repos/${fullName}`, '--jq', '.id']);
    const out = String(r.stdout ?? '').trim();
    return r.exitCode === 0 && /^\d{1,15}$/.test(out) ? Number(out) : undefined;
  } catch {
    return undefined;
  }
}
