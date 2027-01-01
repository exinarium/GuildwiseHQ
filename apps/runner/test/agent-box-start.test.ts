import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES, BUSINESS_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { agentBoxAomOnly, agentBoxMode, ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { homeTemp } from './bin-home.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const role = (key: string) =>
  [...BUILTIN_ROLES, ...BUSINESS_ROLES].find((r) => r.key === key) as (typeof BUILTIN_ROLES)[number];

const linux = { platform: 'linux' as const, sandbox: 'enforced' as const, devops: false };

describe('agentBoxMode: which Claude Code sessions run in the runner box', () => {
  it('Linux with the sandbox enforced: an editing session gets the whole worktree, any other a read-only one', () => {
    expect(agentBoxMode({ scope: null, session: { ...linux, edits: true } })).toEqual({ kind: 'writable' });
    expect(agentBoxMode({ scope: null, session: { ...linux, edits: false } })).toEqual({ kind: 'readOnly' });
  });

  it("keeps today's launch path for DevOps work, `off`, an unsandboxed start, a missing sandbox and other platforms", () => {
    expect(agentBoxMode({ scope: null, session: { ...linux, devops: true, edits: true } })).toBeNull();
    for (const sandbox of ['unsandboxed', 'unavailable'] as const)
      expect(agentBoxMode({ scope: null, session: { ...linux, sandbox, edits: true } })).toBeNull();
    for (const platform of ['darwin', 'win32'] as const)
      expect(agentBoxMode({ scope: null, session: { ...linux, platform, edits: true } })).toBeNull();
    expect(agentBoxMode({ scope: null })).toBeNull();
  });

  it('a path-limited write scope wins on every platform and sandbox state', () => {
    const scope = { dirs: ['/w/docs'], files: [] };
    expect(
      agentBoxMode({ scope, session: { ...linux, platform: 'darwin', sandbox: 'unsandboxed', edits: true } }),
    ).toEqual({ kind: 'scope', scope });
  });

  it('the shell runs only aom for a role without the shell tool, a read-only mention and the CEO', () => {
    const shell = ['read', 'edit', 'shell'];
    expect(agentBoxAomOnly({ tools: shell, chat: false, work: false, ceo: false })).toBe(false);
    expect(agentBoxAomOnly({ tools: ['read', 'web'], chat: false, work: false, ceo: false })).toBe(true);
    expect(agentBoxAomOnly({ tools: shell, chat: true, work: false, ceo: false })).toBe(true);
    expect(agentBoxAomOnly({ tools: shell, chat: true, work: true, ceo: false })).toBe(false);
    expect(agentBoxAomOnly({ tools: shell, chat: false, work: false, ceo: true })).toBe(true);
  });
});

async function world(o: { sandbox: 'required' | 'off'; probeOk?: boolean; agentBox?: false }) {
  const t = realpathSync(homeTemp('abs-'));
  const binDir = join(t, 'bin');
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, 'claude');
  // each session's own settings file (`--settings`), copied while it runs: the session removes it when it ends
  const flagsFile = join(t, 'flags.jsonl');
  writeFileSync(
    bin,
    `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('2.1.400 (Claude Code)'); process.exit(0); }\nconst fs = process.getBuiltinModule('node:fs');\nconst i = process.argv.indexOf('--settings');\nif (i > 0) fs.appendFileSync(${JSON.stringify(flagsFile)}, JSON.stringify(JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8'))) + '\\n');\nconsole.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', usage: { input_tokens: 1, output_tokens: 1 } }));\n`,
  );
  chmodSync(bin, 0o755);
  // the sandbox check finds bubblewrap and socat on this PATH: the runtime reads as enforced
  for (const tool of ['bwrap', 'socat']) {
    writeFileSync(join(binDir, tool), '#!/bin/sh\nexit 0\n');
    chmodSync(join(binDir, tool), 0o755);
  }
  const cwd = join(t, 'data', 'worktrees', 'P4-98eeafb0', 'P4-3');
  mkdirSync(cwd, { recursive: true });
  const paths = runnerPaths(join(t, 'data'));
  const sandbox = await ensureSandbox(paths, A, 'Bob');
  const launches: HarnessLaunch[] = [];
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({
      bin,
      sandbox: o.sandbox,
      authMode: 'api_key',
      apiKey: 'sk-ant-own-key',
    }),
    paths,
    {
      platform: 'linux',
      ...(o.agentBox === false ? { agentBox: false as const } : {}),
      pathVar: `${binDir}:/usr/bin:/bin`,
      scopedBin: () => ({ path: bin, real: bin }),
      scopedProbe: () =>
        o.probeOk === false ? { ok: false, reason: 'bwrap is missing' } : { ok: true, reason: '' },
      launch: async (l) => {
        launches.push(l);
        return {
          command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
          proxy: { denied: () => [] } as never,
          cleanup: async () => {},
        };
      },
    },
  );
  type Perms = (typeof BUILTIN_ROLES)[number]['permissions'];
  const agentOf = (roleKey: string, permissions?: Perms) => {
    const r = role(roleKey);
    return {
      agentId: A,
      name: 'Bob',
      roleKey: r.key,
      seniority: 'senior',
      runtime: 'claude-code',
      model: 'sonnet',
      skills: [],
      permissions: permissions ?? r.permissions,
      isDevops: false,
    };
  };
  const drain = async (s: Awaited<ReturnType<typeof adapter.start>>) => {
    for await (const _ of s.events()) {
      // drain
    }
    return s;
  };
  const start = async (roleKey: string, o: { permissions?: Perms; kind?: string } = {}) => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      return await drain(
        await adapter.start({
          shiftId: 'zz',
          prompt: 'go',
          instructionsMarkdown: '',
          cwd,
          sandbox,
          addDirs: [],
          env: {},
          maxShiftMinutes: 5,
          ...(o.kind ? { kind: o.kind } : {}),
          agent: agentOf(roleKey, o.permissions),
        } as never),
      );
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  };
  const startChat = async (roleKey: string, work: boolean, permissions?: Perms) => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      return await drain(
        await adapter.startChat({
          chatId: 'c1',
          message: 'hi',
          cwd,
          sandbox,
          env: {},
          readOnly: !work,
          ...(work ? { work: true } : {}),
          agent: agentOf(roleKey, permissions),
        } as never),
      );
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  };
  /** The `--settings` file of the last session that ran. */
  const lastFlags = (): FlagSettings => {
    const lines = readFileSync(flagsFile, 'utf8').split('\n').filter(Boolean);
    return JSON.parse(lines.at(-1) as string) as FlagSettings;
  };
  return { cwd, launches, start, startChat, lastFlags };
}

type FlagSettings = { permissions: Record<string, unknown>; sandbox?: unknown };

/** Claude Code's own sandbox is off in the box, and only its file tools are fenced: a shell `cd x && git` runs. */
function expectFileToolFence(s: FlagSettings): void {
  expect(s.sandbox).toBeUndefined();
  expect(s.permissions.blockFileToolReadsOutsideWorkingDirectories).toBe(true);
  expect(s.permissions).not.toHaveProperty('blockReadsOutsideWorkingDirectories');
}

describe('Claude Code sessions in the runner box (Linux)', () => {
  it('builder and tester shifts: the whole worktree writable, a shell of their own; the login never enters the box', async () => {
    const w = await world({ sandbox: 'required' });
    for (const key of ['builder', 'tester']) {
      await w.start(key);
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.cwd).toBe(w.cwd);
      expect(l.sandbox.readOnlyCwd).toBe(false);
      expect(l.sandbox.writeScope).toBeUndefined();
      expect(l.aomOnlyShell).toBeFalsy();
      expect(l.sandbox.fenceHead).toBe(key === 'builder' ? undefined : true);
      expect(JSON.stringify(l.cmd.env)).not.toContain('sk-ant-own-key');
    }
    expect(w.launches).toHaveLength(2);
  });

  it('a reviewer shift: the worktree read-only and nothing to commit', async () => {
    const w = await world({ sandbox: 'required' });
    await w.start('reviewer');
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.readOnlyCwd).toBe(true);
    expect(l.sandbox.mayCommit).toBe(false);
  });

  it('a pre-reviewer shift (no edit, no commit): the worktree read-only', async () => {
    const w = await world({ sandbox: 'required' });
    await w.start('pre_reviewer');
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.readOnlyCwd).toBe(true);
    expect(l.sandbox.mayCommit).toBe(false);
  });

  it('a role that may commit but has no edit tool keeps a writable worktree, as the shift policy gives it', async () => {
    const w = await world({ sandbox: 'required' });
    const base = role('reviewer').permissions;
    const permissions = {
      ...base,
      allowedTools: base.allowedTools.filter((t) => t !== 'edit'),
      mayCommit: true,
    };
    await w.start('reviewer', { permissions });
    const shift = w.launches.at(-1) as HarnessLaunch;
    expect(shift.sandbox.readOnlyCwd).toBe(false);
    expect(shift.sandbox.mayCommit).toBe(true);
    await w.startChat('reviewer', true, permissions);
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readOnlyCwd).toBe(false);
    await w.startChat('reviewer', false, permissions);
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readOnlyCwd).toBe(true);
  });

  it('a consult shift of an editing role stays read-only', async () => {
    const w = await world({ sandbox: 'required' });
    await w.start('builder', { kind: 'consult' });
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readOnlyCwd).toBe(true);
  });

  it('chats: a read-only mention is read-only with an aom-only shell; a working mention edits', async () => {
    const w = await world({ sandbox: 'required' });
    await w.startChat('builder', false);
    const ro = w.launches.at(-1) as HarnessLaunch;
    expect(ro.sandbox.readOnlyCwd).toBe(true);
    expect(ro.aomOnlyShell).toBe(true);
    await w.startChat('builder', true);
    const rw = w.launches.at(-1) as HarnessLaunch;
    expect(rw.sandbox.readOnlyCwd).toBe(false);
    expect(rw.aomOnlyShell).toBeFalsy();
  });

  it('a box that cannot start here refuses the session with the reason, never another sandbox instead', async () => {
    const w = await world({ sandbox: 'required', probeOk: false });
    await expect(w.start('builder')).rejects.toThrow(
      /private space for Claude Code cannot start.*bwrap is missing/,
    );
    expect(w.launches).toHaveLength(0);
  });

  it('sandbox "off" keeps today\'s launch path', async () => {
    const w = await world({ sandbox: 'off' });
    await w.start('builder');
    expect(w.launches).toHaveLength(0);
  });

  it("a boxed shift and a boxed chat fence only the file tools in their --settings file, Claude Code's sandbox off", async () => {
    const w = await world({ sandbox: 'required' });
    await w.start('builder');
    expect(w.launches).toHaveLength(1);
    expectFileToolFence(w.lastFlags());
    await w.start('reviewer');
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readOnlyCwd).toBe(true);
    expectFileToolFence(w.lastFlags());
    await w.startChat('builder', true);
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readOnlyCwd).toBe(false);
    expectFileToolFence(w.lastFlags());
    await w.startChat('builder', false);
    expectFileToolFence(w.lastFlags());
    expect(w.launches).toHaveLength(4);
  });

  it('a path-limited session in the box fences only the file tools as well', async () => {
    const w = await world({ sandbox: 'required' });
    await w.start('architect');
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.writeScope).toBeDefined();
    expectFileToolFence(w.lastFlags());
  });

  it('a session on its own launch path keeps the read block for the shell and Claude Code sandbox', async () => {
    const w = await world({ sandbox: 'required', agentBox: false });
    await w.start('builder');
    const shift = w.lastFlags();
    expect(shift.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(shift.permissions).not.toHaveProperty('blockFileToolReadsOutsideWorkingDirectories');
    expect(shift.sandbox).toBeDefined();
    await w.startChat('builder', true);
    const chat = w.lastFlags();
    expect(chat.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(chat.permissions).not.toHaveProperty('blockFileToolReadsOutsideWorkingDirectories');
    expect(chat.sandbox).toBeDefined();
    expect(w.launches).toHaveLength(0);
  });
});
