import type { ConflictMove } from '@aom/shared';

/** GWP-634: the safe fixes the runner applied, and the format/lint findings it gave back to the shift (empty: none). */
function extrasOf(move: ConflictMove): string {
  const lines: string[] = [];
  if (move.autoFix)
    lines.push(
      `Safe lint/format fixes were applied automatically in a separate commit ${move.autoFix.sha.slice(0, 10)}: ${move.autoFix.fixes} fixes in ${move.autoFix.files.join(', ')}.`,
    );
  if (move.returnedToShift)
    lines.push(`Format/lint findings went back to the DevOps shift ${move.returnedToShift} time(s).`);
  return lines.length ? `\n${lines.join('\n')}` : '';
}

/**
 * GWP-164: the status and summary of a DevOps conflict request, from the runner's own measurement of what it did with the
 * resolution. Without a measurement the agent's summary stands. A resolution the runner set aside (or could not read) is
 * a failed request, and its summary says so first: it never reads "Resolved:".
 */
export function conflictResult(
  agentSummary: string,
  move: ConflictMove | undefined,
): { status: 'done' | 'failed'; summary: string } {
  if (!move) return { status: 'done', summary: agentSummary };
  if (move.status === 'applied') {
    const notRun = move.checksNotRun.length
      ? `\nChecks that did not run before the move (review and test run them again):\n${move.checksNotRun.map((c) => `- ${c.name} (${c.command}): ${c.reason}`).join('\n')}`
      : '';
    return {
      status: 'done',
      summary: `${agentSummary}\n\nApplied: the runner moved ${move.branch}${move.sha ? ` to ${move.sha.slice(0, 10)}` : ''}.${extrasOf(move)}${notRun}`,
    };
  }
  const note = agentSummary.replace(/^\s*resolved:\s*/i, '').trim();
  const reason = (move.reason ?? 'no reason was given').replace(/\.\s*$/, '');
  const head =
    move.status === 'set_aside'
      ? `Set aside: the runner did not apply DevOps's resolution to ${move.branch}. Reason: ${reason}.${move.quarantineRef ? ` The resolution is kept on the quarantine branch ${move.quarantineRef} in ${move.repoPath}.` : ''}`
      : `Not applied: the runner could not apply DevOps's resolution to ${move.branch}. Reason: ${reason}.`;
  return { status: 'failed', summary: `${head}${extrasOf(move)}${note ? `\n\nDevOps's note: ${note}` : ''}` };
}

/** The title and body of the desk alert for a resolution the runner set aside (or could not apply). */
export function conflictSetAsideAlert(move: ConflictMove, label: string): { title: string; body: string } {
  const what = move.status === 'set_aside' ? 'set aside' : 'not applied';
  const reason = (move.reason ?? 'no reason was given').replace(/\.\s*$/, '');
  const by =
    move.refusedBy === 'guard'
      ? ' (a safety guard)'
      : move.refusedBy === 'check'
        ? ' (a check that failed)'
        : '';
  const kept = move.quarantineRef
    ? `\n\nThe resolution is kept on the quarantine branch \`${move.quarantineRef}\` in \`${move.repoPath}\`. Look at it with \`git -C ${move.repoPath} log -1 ${move.quarantineRef}\`.`
    : '';
  return {
    title: `${label}: the conflict resolution was ${what}`.slice(0, 200),
    body: `The Guildwise app did not move ${move.branch}. Reason${by}: ${reason}.${extrasOf(move)}${kept}\n\nWhat happens next: the card goes back to Rework or Build, and DevOps tries again (up to 2 attempts); after that the conflict comes to the desk.`,
  };
}
