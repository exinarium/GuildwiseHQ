/** GitHub's permissions that allow a push (`viewerPermission` of `gh repo view`). */
const PUSH = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);

/**
 * Whether an existing GitHub repository's owner lets this request reuse it: the signed-in login (as before), or the
 * owner this request named when GitHub says the signed-in account may push to the repository. Asks GitHub; an error or
 * a missing answer is no (fail closed). The caller still requires an empty repository or its own clone.
 */
export async function ownerMayReuse(
  gh: (args: string[]) => Promise<{ exitCode?: number | undefined; stdout?: unknown }>,
  o: { fullName: string; owner: string | undefined; login: string },
): Promise<boolean> {
  const owner = o.owner?.toLowerCase();
  if (!owner) return false;
  if (owner === o.login.toLowerCase()) return true;
  const named = o.fullName.split('/')[0]?.toLowerCase();
  if (!named || owner !== named) return false;
  try {
    const r = await gh(['repo', 'view', o.fullName, '--json', 'viewerPermission']);
    if (r.exitCode !== 0) return false;
    const v = JSON.parse(String(r.stdout ?? '')) as { viewerPermission?: unknown } | null;
    return typeof v?.viewerPermission === 'string' && PUSH.has(v.viewerPermission.toUpperCase());
  } catch {
    return false;
  }
}
