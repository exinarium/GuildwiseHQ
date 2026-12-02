import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const ceoRole = BUILTIN_ROLES.find((r) => r.key === 'ceo');
if (!ceoRole) throw new Error('role');

/**
 * Concurrent sessions of one agent share agents/<id>/claude/settings.json and Claude Code applies changes to it live.
 * The session's own env dir therefore lives only in its own `--settings` file, never in the shared one.
 */
describe('the session env dir is allowed by the session own settings file, not the shared one', () => {
  async function setup() {
    const t = tmp();
    const bin = join(t, 'fakeclaude');
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(t, 'args.txt')}"\necho '{"type":"system"}'\nexit 0\n`,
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
        message: 'hi',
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
      return readFileSync(join(t, 'args.txt'), 'utf8').split('\n');
    };
    const shared = () => JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8'));
    return { t, envDir, chat, shared };
  }

  it('a chat: the shared file has no session-env allow entry; --settings names a 0600 file with only the own dir', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.aaaa1111');
    const args = await s.chat('chat-1', d1);
    expect(s.shared().sandbox.filesystem.allowRead ?? []).not.toContain(d1);
    expect(JSON.stringify(s.shared())).not.toContain('chat-1.aaaa1111');
    const i = args.indexOf('--settings');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(join(d1, 'settings.json'));
    expect(JSON.parse(readFileSync(join(d1, 'settings.json'), 'utf8'))).toEqual({
      sandbox: { filesystem: { allowRead: [d1] } },
    });
    expect(statSync(join(d1, 'settings.json')).mode & 0o777).toBe(0o600);
  });

  it('a second chat of the same agent leaves the first session flag file and the shared file free of both dirs', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.aaaa1111');
    const d2 = s.envDir('chat-2.bbbb2222');
    await s.chat('chat-1', d1);
    const first = readFileSync(join(d1, 'settings.json'), 'utf8');
    await s.chat('chat-2', d2);
    expect(readFileSync(join(d1, 'settings.json'), 'utf8')).toBe(first);
    expect(JSON.parse(readFileSync(join(d2, 'settings.json'), 'utf8')).sandbox.filesystem.allowRead).toEqual([
      d2,
    ]);
    const shared = JSON.stringify(s.shared());
    expect(shared).not.toContain(d1);
    expect(shared).not.toContain(d2);
  });

  it('when the flag file cannot be written, the shared file keeps the own dir and no --settings is passed', async () => {
    const s = await setup();
    const d1 = s.envDir('chat-1.cccc3333');
    // a directory where the flag file belongs: the write fails
    mkdirSync(join(d1, 'settings.json'));
    const args = await s.chat('chat-1', d1);
    expect(args).not.toContain('--settings');
    expect(s.shared().sandbox.filesystem.allowRead).toContain(d1);
  });
});
