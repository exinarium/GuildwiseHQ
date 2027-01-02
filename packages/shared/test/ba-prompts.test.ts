import { describe, expect, it } from 'vitest';
import {
  CardDraftSchema,
  type ChatContext,
  getBuiltinRole,
  jiraSkillMd,
  RUNNER_COMMAND_HELP,
  renderChatInstructions,
  unknownRunnerHint,
} from '../src/index.ts';

const k = (s: string): string => `guildwise-runner-uat ${s}`;

const intake: NonNullable<ChatContext['intake']> = {
  intakeId: '0192f3a0-0000-7000-8000-000000000001',
  externalSystem: 'jira',
  externalKey: 'DCPL-1',
  mappedProjectKey: 'P4',
  projects: [{ key: 'P4', name: 'P4', repos: ['p4'] }],
  cards: [],
} as never;

describe('BA prompts (#47, #49, #52)', () => {
  const ba = getBuiltinRole('ba');

  it('the BA role never reads code and never sets the completion action', () => {
    const text = `${ba?.instructions}\n${ba?.coreRules.join('\n')}`;
    expect(text).toMatch(/without reading code/);
    expect(text).toMatch(/Architect/);
    expect(text).not.toMatch(/the repository \(read-only\)/);
    expect(text).toMatch(/Never set completionAction/);
    expect(text).not.toMatch(/draft has: .*completionAction/);
    expect(ba?.coreRules.join(' ')).toMatch(/Never read source code/);
  });

  it('the BA reads Jira through the runner and knows jira-connect', () => {
    const text = `${ba?.instructions}\n${jiraSkillMd(k)}`;
    expect(text).toContain('aom source read --ref <KEY>');
    expect(text).toContain('aom source attachments <KEY>');
    expect(text).toContain('ask the manager to run `guildwise-runner-uat jira-connect` on this workstation.');
    expect(text).not.toMatch(/guildwise-runner jira-connect/);
    expect(jiraSkillMd(k)).toMatch(/Atlassian MCP server/);
  });

  it('the built-in Jira skill shows the placeholder and the help line when the command is not known', () => {
    expect(jiraSkillMd(unknownRunnerHint)).toContain(
      `ask the manager to run \`<runner command> jira-connect (${RUNNER_COMMAND_HELP})\` on this workstation.`,
    );
    expect(jiraSkillMd(unknownRunnerHint)).not.toMatch(/guildwise-runner jira-connect/);
  });

  it('the intake chat says the same and lists no completionAction in the card draft', () => {
    const text = renderChatInstructions(
      { name: 'Bea', roleKey: 'ba', seniority: 'senior' },
      { intake } as ChatContext,
      { runnerCommand: k },
    );
    expect(text).toContain('aom source read --ref <KEY or owner/repo#n>');
    // intake step 1, the `aom source read` bullet and the built-in skill
    expect(text).toContain(
      'If the runner says Jira is not connected, ask the manager to run `guildwise-runner-uat jira-connect` on the workstation. Never invent ticket content.',
    );
    expect(text).toContain(
      'if the runner says Jira is not connected, ask the manager to run `guildwise-runner-uat jira-connect` on the workstation.\n',
    );
    expect(text).toContain('ask the manager to run `guildwise-runner-uat jira-connect` on this workstation.');
    expect(text).not.toMatch(/guildwise-runner jira-connect/);
    expect(text).toMatch(/Do not read source code and never ask the manager for repository/);
    expect(text).not.toMatch(/completion action \(pr, push_branch or merge/);
    expect(text).not.toMatch(/cardType, completionAction/);
  });

  it('an intake draft still parses with a completion action, so the server can refuse it by name', () => {
    expect(CardDraftSchema.safeParse({ title: 't', completionAction: 'pr' }).success).toBe(true);
  });
});
