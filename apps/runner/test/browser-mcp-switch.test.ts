import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { browserMcpServerEntry, ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import type { RuntimeSession } from '../src/adapters/types.ts';
import { BROWSER_MCP_TOOL } from '../src/browser/mcp.ts';
import { browserNote } from '../src/browser/note.ts';
import {
  browserMcpIgnored,
  browserMcpWanted,
  ClaudeRuntimeConfigSchema,
  RunnerConfigSchema,
} from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { typedBrowserTool } from '../src/shifts/supervisor.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';

cleanupTmp();

describe('browserMcp config: off unless a runtime (and model) is listed', () => {
  it('defaults to off', () => {
    const cfg = RunnerConfigSchema.parse({ serverUrl: 'http://x', workstationId: 'w', runnerToken: 't' });
    expect(cfg.browserMcp).toEqual({ runtimes: [], models: [] });
    expect(browserMcpWanted(cfg.browserMcp, 'claude-code', 'sonnet')).toBe(false);
    expect(browserMcpWanted(undefined, 'claude-code', 'sonnet')).toBe(false);
  });

  it('matches the runtime, then an exact model or a prefix ending in *', () => {
    expect(browserMcpWanted({ runtimes: ['claude-code'], models: [] }, 'claude-code', 'any')).toBe(true);
    expect(browserMcpWanted({ runtimes: ['claude-code'], models: [] }, 'codex', 'any')).toBe(false);
    const m = { runtimes: ['claude-code'], models: ['claude-sonnet-*', 'opus'] };
    expect(browserMcpWanted(m, 'claude-code', 'claude-sonnet-5-5')).toBe(true);
    expect(browserMcpWanted(m, 'claude-code', 'opus')).toBe(true);
    expect(browserMcpWanted(m, 'claude-code', 'opus-2')).toBe(false);
    expect(browserMcpWanted(m, 'claude-code', undefined)).toBe(false);
  });

  it('warns at start for a listed runtime whose adapter cannot serve the tool', () => {
    const adapters = new Map<string, { browserMcp?: true }>([
      ['claude-code', { browserMcp: true }],
      ['codex', {}],
    ]);
    expect(browserMcpIgnored({ runtimes: ['claude-code', 'codex', 'nope'], models: [] }, adapters)).toEqual([
      'browserMcp: codex cannot serve the typed browser tool; ignored',
      'browserMcp: nope cannot serve the typed browser tool; ignored',
    ]);
  });
});

describe('the supervisor offers the typed tool only when every gate is on', () => {
  const msg = (o: { kind?: string; browser?: boolean; isDevops?: boolean } = {}) =>
    ({
      kind: o.kind ?? 'card',
      agent: {
        runtime: 'claude-code',
        model: 'sonnet',
        isDevops: o.isDevops ?? false,
        permissions: { browser: o.browser ?? true },
      },
    }) as never;
  const ready = { available: true as const, reach: 'http://127.0.0.1:5173' };
  const claude = { browserMcp: true as const };
  const on = () => true;

  it('a tester card shift with the browser available, a capable adapter and the switch on', () => {
    expect(typedBrowserTool(msg(), ready, claude, on)).toBe(true);
  });

  it('not without the browser tool, the switch, the capability, or a browser shift', () => {
    expect(typedBrowserTool(msg(), { available: false, reason: 'no bwrap' }, claude, on)).toBe(false);
    expect(typedBrowserTool(msg(), ready, claude, () => false)).toBe(false);
    expect(typedBrowserTool(msg(), ready, claude, undefined)).toBe(false);
    expect(typedBrowserTool(msg(), ready, {}, on)).toBe(false);
    expect(typedBrowserTool(msg(), ready, undefined, on)).toBe(false);
    expect(typedBrowserTool(msg({ browser: false }), ready, claude, on)).toBe(false);
    expect(typedBrowserTool(msg({ kind: 'chat' }), ready, claude, on)).toBe(false);
    expect(typedBrowserTool(msg({ isDevops: true }), ready, claude, on)).toBe(false);
  });

  it('asks the switch with the shift runtime and model', () => {
    const asked: unknown[] = [];
    typedBrowserTool(msg(), ready, claude, (r, m) => {
      asked.push([r, m]);
      return true;
    });
    expect(asked).toEqual([['claude-code', 'sonnet']]);
  });
});

describe('the browser note names the typed tool only when it is served', () => {
  const tool = { available: true as const, reach: 'http://127.0.0.1:5173' };
  const shell = { available: false as const, reason: 'x' };

  it('adds one line with the tool name; byte-identical without it', () => {
    const plain = browserNote({ tool, shell });
    expect(browserNote({ tool, shell, typed: false })).toBe(plain);
    const typed = browserNote({ tool, shell, typed: true });
    expect(typed).toContain(BROWSER_MCP_TOOL);
    expect(typed.split('\n').filter((l) => !plain.split('\n').includes(l))).toHaveLength(1);
    expect(browserNote({ tool: { available: false, reason: 'r' }, shell, typed: true })).not.toContain(
      BROWSER_MCP_TOOL,
    );
  });
});

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const tester = BUILTIN_ROLES.find((r) => r.key === 'tester');

describe('Claude Code shift: the typed tool adds one server and one allow rule, nothing else', () => {
  /**
   * A fake claude that copies its own session folder (settings.json, mcp.json) and exits. `box: false` keeps the shift on its
   * own launch path (macOS and an unsandboxed start); `box: true` starts it in the runner's box as on Linux with the sandbox
   * enforced (the launch recorded, the fake started directly).
   */
  async function setup(o: { box: boolean }) {
    const t = tmp();
    const bin = join(t, 'fakeclaude');
    writeFileSync(
      bin,
      `#!/bin/sh
prev=
for a in "$@"; do
  if [ "$prev" = --settings ]; then mkdir -p "${t}/own-$2"; cp -R "$(dirname "$a")/." "${t}/own-$2/"; fi
  prev=$a
done
: > "${t}/started-$2"
echo '{"type":"system"}'
exit 0
`,
    );
    chmodSync(bin, 0o755);
    // the sandbox check finds bubblewrap and socat on this PATH: the runtime reads as enforced
    const binDir = join(t, 'bin');
    mkdirSync(binDir);
    for (const tool of ['bwrap', 'socat']) {
      writeFileSync(join(binDir, tool), '#!/bin/sh\nexit 0\n');
      chmodSync(join(binDir, tool), 0o755);
    }
    const launches: HarnessLaunch[] = [];
    const paths = runnerPaths(join(t, 'data'));
    const sandbox = await ensureSandbox(paths, A, 'Ada');
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin,
        sandbox: 'best_effort',
        authMode: 'oauth',
        oauthToken: 'sk-ant-oat-x',
      }),
      paths,
      o.box
        ? {
            platform: 'linux',
            pathVar: `${binDir}:/usr/bin:/bin`,
            scopedBin: () => ({ path: bin, real: bin }),
            scopedProbe: () => ({ ok: true, reason: '' }),
            launch: async (l) => {
              launches.push(l);
              return {
                command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
                proxy: { denied: () => [] } as never,
                cleanup: async () => {},
              };
            },
          }
        : { agentBox: false },
    );
    const cwd = join(paths.root, 'worktrees', 'P4-98eeafb0', 'P4-1');
    mkdirSync(cwd, { recursive: true });
    const envFile = join(t, 'session.env');
    const shift = async (tag: string, over: object = {}) => {
      const s: RuntimeSession = await adapter.start({
        shiftId: tag,
        prompt: tag,
        instructionsMarkdown: '',
        cwd,
        sandbox,
        addDirs: [],
        readDirs: [],
        env: { AOM_SHIFT_TOKEN: 'tok-secret-123', AOM_SHIFT_ENV_FILE: envFile },
        maxShiftMinutes: 5,
        kind: 'card',
        agent: {
          agentId: A,
          name: 'Ada',
          roleKey: 'tester',
          seniority: 'senior',
          runtime: 'claude-code',
          model: 'sonnet',
          skills: [],
          permissions: tester?.permissions,
          isDevops: false,
        },
        ...over,
      } as never);
      await waitUntil(() => existsSync(join(t, `started-${tag}`)));
      for await (const _ of s.events());
      const read = (f: string) => readFileSync(join(t, `own-${tag}`, f), 'utf8');
      return { settings: JSON.parse(read('settings.json')), mcpRaw: read('mcp.json') };
    };
    return { shift, sandbox, envFile, launches };
  }

  it('in the runner box: off and on differ only by the aom_browser server and the allow rule', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup({ box: true });
      // each boxed session has its own config folder (`config/scoped/<shift>`), named in its rules: compared without the id
      const own = (tag: string, v: unknown) =>
        JSON.parse(JSON.stringify(v).replaceAll(`/scoped/${tag}`, '/scoped/<shift>'));
      const shifted = async (tag: string, over: object = {}) => {
        const r = await s.shift(tag, over);
        return { ...r, settings: own(tag, r.settings) };
      };
      const off = await shifted('off');
      const on = await shifted('on', { browserMcp: true });
      // both shifts of the tester started in the box, with its worktree writable and Claude Code's own sandbox off
      expect(s.launches).toHaveLength(2);
      for (const l of s.launches) expect(l.sandbox.readOnlyCwd).toBe(false);
      expect(off.settings.sandbox).toBeUndefined();
      expect(on.settings.sandbox).toBeUndefined();
      const { permissions: pOn, ...restOn } = on.settings;
      const { permissions: pOff, ...restOff } = off.settings;
      expect(restOn).toEqual(restOff);
      expect(pOn.deny).toEqual(pOff.deny);
      expect(pOn.allow.filter((r: string) => !pOff.allow.includes(r))).toEqual([BROWSER_MCP_TOOL]);
      expect(pOff.allow.filter((r: string) => !pOn.allow.includes(r))).toEqual([]);
      expect(JSON.parse(off.mcpRaw).mcpServers).toEqual({});
      expect(JSON.parse(on.mcpRaw).mcpServers).toEqual(
        browserMcpServerEntry(join(dirname(s.sandbox.home), 'config', 'scoped', 'on'), {
          AOM_SHIFT_ENV_FILE: s.envFile,
        }),
      );
      expect(on.mcpRaw).not.toContain('tok-secret-123');
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('off and on differ only by the aom_browser server and the allow rule; sandbox and deny rules are equal', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      expect(tester?.permissions.browser).toBe(true);
      const s = await setup({ box: false });
      const off = await s.shift('off');
      const on = await s.shift('on', { browserMcp: true });
      // sandbox (files and network) and deny rules: identical
      expect(on.settings.sandbox).toEqual(off.settings.sandbox);
      expect(on.settings.permissions.deny).toEqual(off.settings.permissions.deny);
      const { permissions: pOn, ...restOn } = on.settings;
      const { permissions: pOff, ...restOff } = off.settings;
      expect(restOn).toEqual(restOff);
      // allow: exactly one more rule
      expect(pOff.allow).not.toContain(BROWSER_MCP_TOOL);
      expect(pOn.allow.filter((r: string) => !pOff.allow.includes(r))).toEqual([BROWSER_MCP_TOOL]);
      expect(pOff.allow.filter((r: string) => !pOn.allow.includes(r))).toEqual([]);
      // mcp.json: exactly one more server, started like the guard hooks, with no token
      const mOff = JSON.parse(off.mcpRaw).mcpServers;
      const mOn = JSON.parse(on.mcpRaw).mcpServers;
      expect(mOff).toEqual({});
      expect(Object.keys(mOn)).toEqual(['aom_browser']);
      expect(mOn).toEqual(browserMcpServerEntry(s.sandbox.configDir, { AOM_SHIFT_ENV_FILE: s.envFile }));
      expect(mOn.aom_browser.command).toBe('/bin/sh');
      expect(mOn.aom_browser.args[1]).toMatch(
        /^cd '.+' && AOM_SHIFT_ENV_FILE='.+session\.env' exec .*'browser-mcp'$/,
      );
      expect(on.mcpRaw).not.toContain('tok-secret-123');
      expect(on.mcpRaw).not.toContain('AOM_SHIFT_TOKEN');
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });
});
