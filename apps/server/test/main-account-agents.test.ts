import { describe, expect, it } from 'vitest';
import { mainAccountAgentsOf } from '../src/commands/provider-keys.ts';

/** "Disconnect" of a main ChatGPT or Gemini sign-in names the agents that use it: those whose shifts spend that login. */
describe('mainAccountAgentsOf', () => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

  it('keeps the agents on a Codex or Gemini login, with their scope', () => {
    expect(
      mainAccountAgentsOf([
        { id: id(1), name: 'Ada', runtime: 'codex', model: 'gpt-5', runtimes: [] },
        {
          id: id(2),
          name: 'Linus',
          runtime: 'gemini',
          model: 'gemini-2.5-pro',
          runtimes: [{ id: 'gemini' }],
        },
      ]),
    ).toEqual([
      { scope: 'codex', agentId: id(1), name: 'Ada' },
      { scope: 'gemini', agentId: id(2), name: 'Linus' },
    ]);
  });

  it('leaves out Claude agents and a Gemini CLI that runs on a key (it does not use the sign-in)', () => {
    expect(
      mainAccountAgentsOf([
        { id: id(1), name: 'Grace', runtime: 'claude-code', model: 'claude-opus-5-5', runtimes: [] },
        {
          id: id(2),
          name: 'Alan',
          runtime: 'gemini',
          model: 'gemini-2.5-pro',
          runtimes: [{ id: 'gemini', authVia: 'key' }],
        },
        { id: id(3), name: 'Edsger', runtime: 'codex', model: null, runtimes: null },
      ]),
    ).toEqual([{ scope: 'codex', agentId: id(3), name: 'Edsger' }]);
  });

  it('cuts a long name to what the response allows', () => {
    const [a] = mainAccountAgentsOf([
      { id: id(1), name: 'x'.repeat(300), runtime: 'codex', model: 'gpt-5', runtimes: [] },
    ]);
    expect(a?.name).toHaveLength(120);
  });
});
