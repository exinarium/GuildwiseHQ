import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { AGENT_WIDE_CLAUDE_SETTINGS } from '../src/adapters/claude-session-settings.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const ceoRole = BUILTIN_ROLES.find((r) => r.key === 'ceo');
if (!ceoRole) throw new Error('role');

/**
 * GWP-49 (folds in GWP-40): concurrent sessions of one agent share agents/<id>/claude/settings.json and Claude Code applies
 * changes to it live. Each session's whole policy, its env dir included, therefore lives only in its own `--settings` file;
 * the shared file holds no per-session value.
 */
describe('the session env dir is allowed by the session own settings file, not the shared one', () => {
  async function setup() {
    const t = tmp();
    const bin = join(t, 'fakeclaude');
    // the message ($2) names the copy: one per chat
    writeFileSync(
      bin,
      `#!/bin/sh\nprev=\nfor a in "$@"; do if [ "$prev" = --settings ]; then mkdir -p "${t}/own-$2"; cp -R "$(dirname "$a")/." "${t}/own-$2/"; printf '%s\\n' "$a" > "${t}/path-$2"; fi; prev=$a; done\necho '{"type":"system"}'\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
    const paths = runnerPaths(join(t, 'data'));
    const sandbox = await ensureSandbox(paths, A, 'Ada');
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'best_effort' }),
      paths,
    );
    const envDir = (name: string) => {
      const d = join(paths.root, 'session-env', name);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      return d;
    };
    const agent = {
      agentId: A,
      name: 'Ada',
      roleKey: 'ceo',
      seniority: 'senior',
      runtime: 'claude-code',
      model: 'sonnet',
      skills: [],
      permissions: (ceoRole as NonNullable<typeof ceoRole>).permissions,
      isDevops: false,
    };
    const chat = async (id: string, dir: string) => {
      const input: any = {
        chatId: id,
        orgId: 'o1',
        message: id,
        cwd: sandbox.scratch,
        sandbox,
        env: {
          AOM_IPC_URL: 'http://127.0.0.1:45319',
          AOM_SHIFT_ENV_FILE: join(dir, 'env.json'),
        },
        agent,
      };
      const s = await (adapter as any).startChatSession(
        input,
        input,
        false,
        (adapter as any).account('main'),
      );
      for await (const _ of s.events());
    };
    const own = (id: string) => JSON.parse(readFileSync(join(t, `own-${id}`, 'settings.json'), 'utf8'));
    const ownPath = (id: string) => readFileSync(join(t, `path-${id}`), 'utf8').trim();
    const shared = () => JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8'));
    return { t, sandbox, envDir, chat, shared, own, ownPath };
  }

  it('a chat: the env dir is in the own --settings file; the shared file has no per-session value', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.aaaa1111');
    await s.chat('chat-1', d1);
    expect(s.own('chat-1').sandbox.filesystem.allowRead).toContain(d1);
    expect(s.ownPath('chat-1').startsWith(join(s.sandbox.configDir, 'session-settings'))).toBe(true);
    expect(s.shared()).toEqual(AGENT_WIDE_CLAUDE_SETTINGS);
    expect(JSON.stringify(s.shared())).not.toContain('chat-1.aaaa1111');
    // the file and its folder are private to the session while it runs, and gone afterwards
    expect(existsSync(dirname(s.ownPath('chat-1')))).toBe(false);
  });

  it('a second chat of the same agent leaves the first session file and the shared file free of both dirs', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.aaaa1111');
    const d2 = s.envDir('chat-2.bbbb2222');
    await s.chat('chat-1', d1);
    const first = JSON.stringify(s.own('chat-1'));
    await s.chat('chat-2', d2);
    expect(JSON.stringify(s.own('chat-1'))).toBe(first);
    expect(s.own('chat-2').sandbox.filesystem.allowRead).toContain(d2);
    expect(s.own('chat-2').sandbox.filesystem.allowRead).not.toContain(d1);
    expect(s.own('chat-1').sandbox.filesystem.allowRead).not.toContain(d2);
    expect(s.ownPath('chat-1')).not.toBe(s.ownPath('chat-2'));
    const shared = JSON.stringify(s.shared());
    expect(shared).not.toContain(d1);
    expect(shared).not.toContain(d2);
  });

  it('the session file is private (0600 in a 0700 folder) while the session runs', async () => {
    const s = await setup();
    const bin = join(s.t, 'fakeclaude');
    writeFileSync(
      bin,
      `#!/bin/sh\nprev=\nfor a in "$@"; do if [ "$prev" = --settings ]; then stat -c '%a' "$a" > "${s.t}/mode-file"; stat -c '%a' "$(dirname "$a")" > "${s.t}/mode-dir"; fi; prev=$a; done\necho '{"type":"system"}'\nexit 0\n`,
    );
    await s.chat('chat-1', s.envDir('chat-1.aaaa1111'));
    expect(readFileSync(join(s.t, 'mode-file'), 'utf8').trim()).toBe('600');
    expect(readFileSync(join(s.t, 'mode-dir'), 'utf8').trim()).toBe('700');
    expect(statSync(s.sandbox.configDir).isDirectory()).toBe(true);
  });

  it('when the own file cannot be written, the start fails (no fallback to the shared file)', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.cccc3333');
    // a file where the folder of the session files belongs: the write fails
    writeFileSync(join(s.sandbox.configDir, 'session-settings'), 'x');
    await expect(s.chat('chat-1', d1)).rejects.toThrow(/could not write the session's own Claude settings/);
    expect(existsSync(join(s.t, 'own-chat-1'))).toBe(false);
    // nothing per-session was written to the shared file either
    expect(existsSync(join(s.sandbox.configDir, 'settings.json'))).toBe(false);
  });
});
