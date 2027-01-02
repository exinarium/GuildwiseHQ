import { describe, expect, it } from 'vitest';
import {
  AI_HOME_KINDS,
  CODE_HOME_KINDS,
  homeOfKind,
  legacySetupTarget,
  serviceLink,
  settingsLink,
  settingsTarget,
  summarizeSetup,
} from '../lib/service-home.ts';

const sp = (s: string) => new URLSearchParams(s);

describe('homeOfKind', () => {
  it('puts every code host on Code hosting and every AI kind on AI accounts', () => {
    for (const k of CODE_HOME_KINDS) expect(homeOfKind(k)).toBe('code');
    for (const k of AI_HOME_KINDS) expect(homeOfKind(k)).toBe('ai');
    expect(homeOfKind('direct')).toBe('ai');
    expect(homeOfKind('opencode')).toBe('ai');
  });

  it('leaves trackers, MCP and delivery on Integrations', () => {
    for (const k of ['jira', 'mcp', 'whatsapp', 'google-sheets', '']) expect(homeOfKind(k)).toBeNull();
  });
});

describe('serviceLink', () => {
  it.each([
    [['w1', 'github', { connect: true }], '/settings/code?computer=w1&service=github&connect=1'],
    [
      ['w1', 'claude-code:work', { connect: true }],
      '/settings/ai?computer=w1&service=claude-code%3Awork&connect=1',
    ],
    [['w1', 'anthropic'], '/settings/ai?computer=w1&service=anthropic'],
    [[null, 'ssh'], '/settings/code?service=ssh'],
    [['w1', 'mcp:atl'], '/settings/computers/w1/integrations?focus=mcp%3Aatl'],
    [[null, 'jira'], '/integrations?focus=jira'],
    [['w1', 'whatsapp', { connect: true }], '/settings/computers/w1/integrations?focus=whatsapp&connect=1'],
    [['w1'], '/settings/computers/w1/integrations'],
    [[undefined], '/integrations'],
  ] as const)('%j -> %s', (args, out) => {
    expect(serviceLink(...(args as unknown as Parameters<typeof serviceLink>))).toBe(out);
  });
});

describe('settingsLink', () => {
  it('keeps connect only with a service', () => {
    expect(settingsLink('code')).toBe('/settings/code');
    expect(settingsLink('ai', { computer: 'w1', connect: true })).toBe('/settings/ai?computer=w1');
    expect(settingsLink('ai', { computer: 'w1', service: 'keys', connect: true })).toBe(
      '/settings/ai?computer=w1&service=keys&connect=1',
    );
  });
});

describe('legacySetupTarget', () => {
  it.each([
    ['w1', 'focus=github&connect=1', '', '/settings/code?computer=w1&service=github&connect=1'],
    ['w1', 'focus=github', '', '/settings/code?computer=w1&service=github'],
    [null, 'focus=gitlab%3Agit.example.com', '', '/settings/code?service=gitlab%3Agit.example.com'],
    ['w1', 'focus=bitbucket-cloud', '', '/settings/code?computer=w1&service=bitbucket-cloud'],
    ['w1', 'focus=azure-devops&connect=1', '', '/settings/code?computer=w1&service=azure-devops&connect=1'],
    [
      'w1',
      'focus=ssh%3Agithub%40github.com',
      '',
      '/settings/code?computer=w1&service=ssh%3Agithub%40github.com',
    ],
    ['w1', 'focus=claude-code&connect=1', '', '/settings/ai?computer=w1&service=claude-code&connect=1'],
    ['w1', 'focus=codex%3Awork&connect=1', '', '/settings/ai?computer=w1&service=codex%3Awork&connect=1'],
    [null, 'focus=gemini', '', '/settings/ai?service=gemini'],
    ['w1', 'focus=openai%3Awork', '', '/settings/ai?computer=w1&service=openai%3Awork'],
    ['w1', '', '#group-git', '/settings/code?computer=w1'],
    ['w1', '', '#h-git', '/settings/code?computer=w1'],
    ['w1', '', '#group-ai', '/settings/ai?computer=w1'],
    [null, '', '#h-ai-keys', '/settings/ai'],
  ])('%s ?%s %s -> %s', (id, search, hash, out) => {
    expect(legacySetupTarget(id, sp(search), hash)).toBe(out);
  });

  it.each([
    ['focus=jira&connect=1', ''],
    ['focus=mcp%3Ax', ''],
    ['focus=whatsapp', ''],
    ['focus=google-sheets', ''],
    ['', ''],
    ['', '#group-mcp'],
    // a focus wins over a hash
    ['focus=jira', '#group-git'],
  ])('?%s %s stays on Integrations', (search, hash) => {
    expect(legacySetupTarget('w1', sp(search), hash)).toBeNull();
  });
});

describe('settingsTarget', () => {
  it('reads computer, service and connect', () => {
    expect(settingsTarget(sp('computer=w1&service=gitlab&connect=1'))).toEqual({
      computer: 'w1',
      service: 'gitlab',
      connect: true,
      access: false,
    });
    expect(settingsTarget(sp(''))).toEqual({ computer: null, service: null, connect: false, access: false });
  });

  it("github=<id> opens that computer's GitHub questions", () => {
    expect(settingsTarget(sp('github=w1'))).toEqual({
      computer: 'w1',
      service: 'github',
      connect: false,
      access: true,
    });
  });
});

describe('summarizeSetup', () => {
  const f = (label: string, state: 'connected' | 'not_connected' | 'attention' | 'unknown') => ({
    label,
    state,
  });

  it('attention wins and names those in order', () => {
    expect(
      summarizeSetup([f('GitHub', 'connected'), f('GitLab', 'attention'), f('SSH', 'attention')]),
    ).toEqual({
      state: 'attention',
      names: ['GitLab', 'SSH'],
    });
  });

  it('then connected, in order', () => {
    expect(summarizeSetup([f('GitHub', 'connected'), f('GitLab', 'unknown'), f('SSH', 'connected')])).toEqual(
      {
        state: 'connected',
        names: ['GitHub', 'SSH'],
      },
    );
  });

  it('unknown counts as not connected unless every fact is unknown', () => {
    expect(summarizeSetup([f('GitHub', 'not_connected'), f('SSH', 'unknown')])).toEqual({
      state: 'not_connected',
      names: [],
    });
    expect(summarizeSetup([f('GitHub', 'unknown')]).state).toBe('unknown');
    expect(summarizeSetup([]).state).toBe('unknown');
  });
});
