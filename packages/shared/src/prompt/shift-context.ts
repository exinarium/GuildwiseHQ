/**
 * The per-shift text of a session. The instruction block stays the same for every agent of a role (so the prompt cache
 * of one session serves the next); what differs per shift (who the agent is, the stage's outcomes, the time limit, the
 * base commit, the folders, attachments, code graph and the runner's notes) goes into the first user message as a
 * `# This shift` section instead. Pure string work; unit tested.
 */

import { CONTINUE_COMMAND_LINE, STILL_BLOCKED, STILL_BLOCKED_WITH_CONTINUE } from './instructions.ts';

export type ShiftNoteKey =
  | 'identity'
  | 'task'
  | 'report'
  | 'time_limit'
  | 'base_commit'
  | 'kept_worktree'
  | 'capabilities'
  | 'playbooks'
  | 'worktree_prep'
  | 'folders'
  | 'attachments'
  | 'form_submission'
  | 'graph'
  | 'update_branch'
  | 'recheck'
  | 'scratch_clone'
  | 'toolchains'
  | 'mcp_sign_in'
  | 'environment'
  | 'test_services'
  | 'tester_scratch'
  | 'browser'
  | 'suite_job';

/** One piece of per-shift text: it goes into the first user message, never into the instruction block. */
export interface ShiftNote {
  key: ShiftNoteKey;
  text: string;
}

/**
 * Options of a renderer that can keep its per-shift values out of the instruction block: given `notes`, the renderer
 * writes a fixed sentence that points at `# This shift` and pushes the values there; without it, the text is as before.
 */
export interface ShiftNoteSink {
  notes?: ShiftNote[] | undefined;
}

/** The order of the notes in `# This shift`: who and what first, then where, then the rest. */
export const SHIFT_NOTE_ORDER: readonly ShiftNoteKey[] = [
  'identity',
  'task',
  'report',
  'time_limit',
  'base_commit',
  'kept_worktree',
  'folders',
  'attachments',
  'form_submission',
  'graph',
  'update_branch',
  'worktree_prep',
  'capabilities',
  'playbooks',
  'recheck',
  'scratch_clone',
  'toolchains',
  'mcp_sign_in',
  'environment',
  'test_services',
  'tester_scratch',
  'browser',
  'suite_job',
];

export const SHIFT_CONTEXT_HEADING = '# This shift';

/** The runner verb behind `aom shift context` (answered by the runner from the shift's own notes). */
export const SHIFT_CONTEXT_RPC = 'shift.context';

/** The `# This shift` section: the notes in SHIFT_NOTE_ORDER (same key: in the order given), each text unchanged. */
export function renderShiftContext(notes: readonly ShiftNote[]): string {
  const kept = notes.filter((n) => n.text.trim() !== '');
  if (kept.length === 0) return '';
  const rank = (k: ShiftNoteKey) => SHIFT_NOTE_ORDER.indexOf(k);
  const sorted = kept
    .map((n, i) => ({ n, i }))
    .sort((a, b) => rank(a.n.key) - rank(b.n.key) || a.i - b.i)
    .map(({ n }) => n.text.trim());
  return `${SHIFT_CONTEXT_HEADING}\n\n${sorted.join('\n\n')}\n`;
}

/** The first user message: the shift context, then the prompt as before. No notes: the prompt unchanged. */
export function firstMessage(notes: readonly ShiftNote[], prompt: string): string {
  const ctx = renderShiftContext(notes);
  return ctx ? `${ctx}\n${prompt}` : prompt;
}

const IDENTITY_HEADING = '# Who you are';
const TIME_LIMIT = /^(- )?This shift may run for at most \d+ minutes\.$/;
const STAGE_OUTCOMES = /^Allowed outcomes for the ".*" stage:$/;
const OUTCOME_ITEM = /^- \S+( \([a-z_]+\))?: .*$/;
const OUTCOME_COMMAND = /^ {2}`(aom .*)`$/;

/**
 * Splits a rendered instruction block into the part that is the same for every agent of the role and the per-shift
 * notes: the `# Who you are` section, the outcome list (with its `Allowed outcomes for the "<stage>" stage:` heading),
 * the `aom continue` line and the still-blocked sentence, and the time-limit line. Every other line stays where it is.
 * An outcome list whose every command is already in `prompt` (the card prompt's "Your job in this shift") is not
 * repeated. Works on every renderer's text, so no security rule can move: only the lines above match.
 */
export function splitShiftInstructions(
  markdown: string,
  prompt = '',
): { instructions: string; notes: ShiftNote[] } {
  const notes: ShiftNote[] = [];
  let text = markdown;

  // who you are: from its heading to the next top-level heading
  const at = text.startsWith(IDENTITY_HEADING) ? 0 : text.indexOf(`\n${IDENTITY_HEADING}\n`);
  if (at >= 0) {
    const start = at === 0 ? 0 : at + 1;
    const next = text.slice(start + IDENTITY_HEADING.length).search(/\n\n# /);
    const end = next < 0 ? text.length : start + IDENTITY_HEADING.length + next;
    notes.push({ key: 'identity', text: text.slice(start, end).trim() });
    text = `${text.slice(0, start)}${text.slice(end).replace(/^\n+/, '')}`;
  }

  // the still-blocked sentence (which one depends on the stage) and the continue line
  const report: string[] = [];
  for (const sentence of [STILL_BLOCKED_WITH_CONTINUE, STILL_BLOCKED]) {
    if (text.includes(` ${sentence}`)) {
      text = text.replace(` ${sentence}`, '');
      report.push(sentence);
      break;
    }
  }
  if (text.includes(`${CONTINUE_COMMAND_LINE}\n`)) {
    text = text.replace(`${CONTINUE_COMMAND_LINE}\n`, '');
    report.push('Other commands of this stage:', CONTINUE_COMMAND_LINE);
  }

  // outcomes and the time limit, line by line
  const lines = text.split('\n');
  const out: string[] = [];
  const outcomes: string[] = [];
  let timeLimit = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const nextLine = lines[i + 1] ?? '';
    if (TIME_LIMIT.test(line)) {
      timeLimit = line.replace(/^- /, '');
      continue;
    }
    if (STAGE_OUTCOMES.test(line)) {
      outcomes.push(line);
      continue;
    }
    if (OUTCOME_ITEM.test(line) && OUTCOME_COMMAND.test(nextLine)) {
      outcomes.push(line, nextLine);
      i++;
      continue;
    }
    out.push(line);
  }
  text = `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;

  const commands = outcomes.map((l) => OUTCOME_COMMAND.exec(l)?.[1]).filter((c): c is string => !!c);
  const told = commands.length > 0 && commands.every((c) => prompt.includes(c));
  const parts: string[] = [];
  if (outcomes.length > 0 && !told)
    parts.push(
      (STAGE_OUTCOMES.test(outcomes[0] as string) ? outcomes : ['Outcomes of this shift:', ...outcomes]).join(
        '\n',
      ),
    );
  if (report.length > 0) parts.push(report.join('\n'));
  if (parts.length > 0) notes.push({ key: 'report', text: parts.join('\n\n') });
  if (timeLimit) notes.push({ key: 'time_limit', text: timeLimit });
  return { instructions: text, notes };
}
