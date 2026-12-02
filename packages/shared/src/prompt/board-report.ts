/**
 * After a batch of board actions an agent reports what the board shows, not what the commands printed. A command can fail
 * after its effect landed (a lost token, a timeout), and a retry of a create makes a duplicate.
 */
export const BOARD_REPORT_RULE =
  'After a batch of board actions (creating, specifying, moving, splitting or cancelling cards), read the board again and report each item as it is now: created, specified, the stage it is in, or failed and why. Do not just relay command output: if a command reported a failure but the board shows the action took effect, report that item as done. Before repeating a create or another action that reported a failure, check the board first, so nothing is done twice. If `aom` says the session has ended, stop and report; if it says the token file cannot be read while the session runs, report that as a workstation fault.';

/** The CEO's wording of the read step. */
export const CEO_BOARD_REPORT_RULE = `${BOARD_REPORT_RULE} Read it with \`aom ceo show card <REF>\` for each card or \`aom ceo snapshot\` for the whole board.`;
