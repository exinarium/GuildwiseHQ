import { COMMON_TOOLS, IPC_REPORT_PATH, type ShiftReport } from '@aom/shared';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { redact } from '../secrets/redact.ts';
import { buildToolSet, callRpc, capToolResult, type IpcTarget, resultText, ToolRefused } from './tools.ts';

/**
 * The tools of an office shift (office work only): read the card, comment, ask a non-blocking question, report the outcome, plus the skill and ledger reads
 * every turn has. Each is exactly what the `aom` CLI sends over the runner's IPC with the shift's token, so the runner's handler
 * and the server's permission check decide what is allowed. There is no file, shell, git, repository or DevOps tool, by
 * construction: the model cannot ask for one.
 */
export const OFFICE_SHIFT_TOOL_NAMES = [
  'card_show',
  'comment',
  'question',
  'report',
  'skill_show',
  'skill_list',
  'ledger_search',
];

/** The name of the tool that ends the shift; a shift that never calls it exits 1. */
export const OFFICE_REPORT_TOOL = 'report';

async function sendReport(ipc: IpcTarget, rep: ShiftReport, signal?: AbortSignal): Promise<string> {
  let res: Response;
  try {
    res = await (ipc.fetch ?? fetch)(`${ipc.url}${IPC_REPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ipc.token}` },
      body: JSON.stringify({ report: rep }),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    throw new Error(`cannot reach the runner: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 401) throw new ToolRefused('this shift is over (its token is no longer valid)');
  let body: { accepted?: boolean; message?: string; error?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // empty body
  }
  if (res.status !== 200 || !body.accepted)
    throw new ToolRefused(
      redact(body.message ?? body.error ?? `the report was rejected (HTTP ${res.status})`),
    );
  return body.message ?? 'Recorded.';
}

/** The AI SDK tools of an office shift. `onReported` is called once the outcome report was accepted. */
export function officeShiftTools(ipc: IpcTarget, onReported: () => void, signal?: AbortSignal): ToolSet {
  return {
    card_show: tool({
      description: 'Show the card being worked and its brief (what `aom card` prints).',
      inputSchema: z.object({}),
      execute: async () => capToolResult(resultText(await callRpc(ipc, 'card.get', {}, signal))),
    }),
    comment: tool({
      description: 'Post a note on the card thread without ending the shift.',
      inputSchema: z.object({ note: z.string().min(1).max(20_000) }),
      execute: async ({ note }) => sendReport(ipc, { kind: 'comment', note } as ShiftReport, signal),
    }),
    question: tool({
      description:
        'Ask the manager a question without ending the shift (what `aom question --non-blocking` sends). Keep working; the answer comes on the card thread. Give at least two options that together cover every answer the owner can want, recommend (the index of the option you advise, counting from 0) and why (the reason in one line); a question without them is refused.',
      inputSchema: z.object({
        text: z.string().min(1).max(20_000),
        options: z.array(z.string().min(1).max(500)).min(2).max(10),
        recommend: z.number().int().min(0).max(9),
        why: z.string().min(1).max(200),
        doing: z.string().max(2_000).default(''),
      }),
      execute: async ({ text, options, recommend, why, doing }) =>
        sendReport(
          ipc,
          {
            kind: 'question',
            text,
            options,
            recommend,
            recommendWhy: why.replace(/\s+/g, ' ').trim(),
            doing,
            blocking: false,
            force: false,
            wait: false,
            converts: false,
          } as ShiftReport,
          signal,
        ),
    }),
    [OFFICE_REPORT_TOOL]: tool({
      description:
        'End the shift with one of the allowed outcomes of this stage (its id, as the instructions list them) and the note. The full text of the work goes in the note.',
      inputSchema: z.object({ outcomeId: z.string().min(1).max(64), note: z.string().min(1).max(20_000) }),
      execute: async ({ outcomeId, note }) => {
        const msg = await sendReport(
          ipc,
          { kind: 'outcome', outcomeId, note, data: {} } as ShiftReport,
          signal,
        );
        onReported();
        return msg;
      },
    }),
    ...buildToolSet(COMMON_TOOLS, ipc, signal),
  };
}
