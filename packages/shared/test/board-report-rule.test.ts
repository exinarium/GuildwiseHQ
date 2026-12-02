import { describe, expect, it } from 'vitest';
import { BOARD_REPORT_RULE, CEO_BOARD_REPORT_RULE } from '../src/prompt/board-report.ts';
import { CEO_RULES_TEXT } from '../src/prompt/ceo.ts';
import { renderChatInstructions } from '../src/prompt/chat.ts';
import { renderDirectSystemPrompt } from '../src/prompt/direct.ts';

/** After a batch of board actions an agent reports what the board shows, not what the commands printed. */
describe('the board report rule', () => {
  it('says to re-read the board, report per item, and that a failed command may still have worked', () => {
    expect(BOARD_REPORT_RULE).toContain('read the board again');
    expect(BOARD_REPORT_RULE).toContain('report each item as it is now');
    expect(BOARD_REPORT_RULE).toContain('reported a failure but the board shows the action took effect');
    expect(BOARD_REPORT_RULE).toContain('check the board first, so nothing is done twice');
    expect(CEO_BOARD_REPORT_RULE).toContain('aom ceo snapshot');
  });

  it('is in the CEO rules, every chat and the direct-model chat', () => {
    expect(CEO_RULES_TEXT).toContain(CEO_BOARD_REPORT_RULE);
    const agent = { name: 'Ada', roleKey: 'ceo', seniority: 'senior' } as never;
    const ctx = { projectKey: 'GWP' } as never;
    expect(renderChatInstructions(agent, ctx)).toContain(BOARD_REPORT_RULE);
    expect(renderChatInstructions({ ...(agent as object), roleKey: 'builder' } as never, ctx)).toContain(
      BOARD_REPORT_RULE,
    );
    expect(renderDirectSystemPrompt({ chat: { agent, context: ctx }, tools: [] })).toContain(
      BOARD_REPORT_RULE,
    );
  });
});
