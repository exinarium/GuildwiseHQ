/** The commits the verdicts were given for, with a hint when one is not the commit the branch is at. */
export function verdictRows(
  lean:
    | {
        headSha: string | null;
        reviewedSha?: string | null | undefined;
        testedSha?: string | null | undefined;
        ownerApproval?: { approvedSha: string | null } | null | undefined;
      }
    | null
    | undefined,
): { k: string; v: string }[] {
  if (!lean) return [];
  const row = (k: string, sha: string | null | undefined) =>
    sha
      ? [{ k, v: `${sha.slice(0, 10)}${lean.headSha && sha !== lean.headSha ? ' (earlier commit)' : ''}` }]
      : [];
  return [
    ...row('Reviewed at', lean.reviewedSha),
    ...row('Tested at', lean.testedSha),
    ...row('Owner approved at', lean.ownerApproval?.approvedSha),
  ];
}
