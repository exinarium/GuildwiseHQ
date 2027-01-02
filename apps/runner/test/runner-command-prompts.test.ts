import { BUILTIN_ROLES, type ServerToRunnerOf, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { shiftTexts } from '../src/devops/requests.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

// The agent prompts the runner writes name this runner's own command (cliHint), not a bare program name.

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  resetCliHint();
});

const devopsRole = BUILTIN_ROLES.find((r) => r.key === 'devops');
if (!devopsRole) throw new Error('role');

describe('DevOps shift instructions', () => {
  it("name this runner's command for a git login", () => {
    resetCliHint('guildwise-runner-uat');
    const msg = makeDevopsStart({ summary: 'Connect GitHub' }) as unknown as ServerToRunnerOf<'shift.start'>;
    const { instructions } = shiftTexts(msg, msg.brief);
    expect(instructions).toContain(
      "tell the user to run `guildwise-runner-uat git-connect <provider>` or use the app's Connect helper.",
    );
  });

  it('show the placeholder and the help line when the command is not known', () => {
    resetCliHint(null);
    const msg = makeDevopsStart({ summary: 'Connect GitHub' }) as unknown as ServerToRunnerOf<'shift.start'>;
    const { instructions } = shiftTexts(msg, msg.brief);
    expect(instructions).toContain(
      'tell the user to run `<runner command> git-connect <provider> (The command is guildwise-runner',
    );
  });
});

describe('DevOps chat instructions', () => {
  it("name this runner's command for a git login", async () => {
    resetCliHint('guildwise-runner-uat');
    h = await startHarness();
    const adapter = h.runner.chat.deps.adapters.get('mock') as unknown as {
      writeInstructions(s: unknown, md: string): Promise<void>;
    };
    let instructions = '';
    const origWrite = adapter.writeInstructions.bind(adapter);
    adapter.writeInstructions = async (s, md) => {
      instructions = md;
      return origWrite(s, md);
    };
    const msg = {
      chatId: uuidv7(),
      threadId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
      agent: {
        agentId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        name: 'Dev',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'mock',
        model: 'mock',
        skills: [],
        permissions: devopsRole.permissions,
        isDevops: true,
      },
      message: 'connect github',
      context: {},
    };
    h.server.send('chat.start', msg);
    await h.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
    expect(instructions).toContain(
      'tell the user to run `guildwise-runner-uat git-connect <provider>` in a terminal here or use the Connect helper',
    );
  });
});
