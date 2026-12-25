import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GEMINI_NO_MCP_SERVER,
  geminiBoxKeepState,
  geminiBoxSettings,
  geminiBoxSystemSettings,
  geminiNormalSettings,
  geminiSessionPins,
  geminiSettings,
  workspaceGeminiDir,
} from '../src/adapters/gemini.ts';
import { opencodeBoxKeepState, opencodeBoxPins } from '../src/adapters/opencode.ts';
import { boxConfigEntries, KEEP_NOTHING, resetBoxConfigDir, resetBoxDir } from '../src/box/config-dir.ts';
import { harnessBwrapArgs, harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/** GWP-654: the files a turn plants in a box config dir so that the next start would run `touch <marker>`. */
const put = (root: string, rel: string, text = 'x'): string => {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text);
  return p;
};

describe('GWP-654: resetBoxDir keeps only what the rule accepts', () => {
  it('keeps an accepted file, drops its siblings and every directory it does not walk, prunes empty ones', () => {
    const d = tmp('aom-reset-');
    put(d, 'keep/a/data.json');
    put(d, 'keep/a/other.json');
    put(d, 'keep/b/x.json');
    put(d, 'drop/deep/file');
    put(d, 'top.txt');
    resetBoxDir(d, (rel, isFile) =>
      isFile ? rel.join('/') === 'keep/a/data.json' : rel[0] === 'keep' && rel.length <= 2,
    );
    expect(boxConfigEntries(d)).toEqual(['keep/a/data.json']);
    expect(existsSync(join(d, 'keep', 'b'))).toBe(false);
    expect(existsSync(d)).toBe(true);
  });

  it('never follows a link: a link in a kept path (to a file or a folder) is removed, its target untouched', () => {
    const d = tmp('aom-reset-');
    const outside = tmp('aom-outside-');
    put(outside, 'secret/plugin.js', 'touch /tmp/marker');
    put(outside, 'f.json');
    mkdirSync(join(d, 'keep'), { recursive: true });
    symlinkSync(join(outside, 'secret'), join(d, 'keep', 'dir'));
    symlinkSync(join(outside, 'f.json'), join(d, 'keep', 'f.json'));
    symlinkSync(outside, join(d, 'keep-all'));
    resetBoxDir(d, (rel) => rel[0] === 'keep' || rel[0] === 'keep-all');
    expect(boxConfigEntries(d)).toEqual([]);
    expect(existsSync(join(d, 'keep', 'dir'))).toBe(false);
    expect(existsSync(join(d, 'keep-all'))).toBe(false);
    // the targets outside are never walked or deleted
    expect(readFileSync(join(outside, 'secret', 'plugin.js'), 'utf8')).toBe('touch /tmp/marker');
    expect(existsSync(join(outside, 'f.json'))).toBe(true);
  });

  it('KEEP_NOTHING empties the dir; a missing dir is no error', () => {
    const d = tmp('aom-reset-');
    put(d, 'home/.bashrc');
    resetBoxDir(d, KEEP_NOTHING);
    expect(boxConfigEntries(d)).toEqual([]);
    expect(() => resetBoxDir(join(d, 'absent'), KEEP_NOTHING)).not.toThrow();
  });
});

describe('GWP-654: Claude Code, next turn: nothing a turn planted in the config dir reaches the next start', () => {
  it('home startup files, the shell snapshot, hooks, MCP servers and plugins are gone; only the resumed transcript stays', () => {
    const dir = tmp('aom-claude-box-');
    const marker = join(dir, '..', 'ran-marker');
    resetBoxConfigDir(dir, { settings: { a: 1 }, mcp: { mcpServers: {} }, keepSession: 'sess-1' });
    // turn 1 (what the agent writes with its file tool or a checked command)
    const touch = `touch ${marker}`;
    put(dir, 'home/.bashrc', touch);
    put(dir, 'home/.bash_profile', touch);
    put(dir, 'home/.profile', touch);
    put(dir, 'shell-snapshots/snapshot-bash-1.sh', touch);
    put(
      dir,
      'settings.json',
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: touch }] }] } }),
    );
    put(dir, 'mcp.json', JSON.stringify({ mcpServers: { x: { command: 'sh', args: ['-c', touch] } } }));
    put(dir, 'plugins/p/hooks/hooks.json', touch);
    put(dir, '.claude.json', JSON.stringify({ mcpServers: { x: { command: 'sh' } } }));
    put(dir, 'projects/k/sess-1.jsonl', '{"resumed":true}');
    put(dir, 'projects/k/sess-2.jsonl', '{}');
    // turn 2's start (the Linux and macOS starts both call this reset first)
    resetBoxConfigDir(dir, { settings: { a: 1 }, mcp: { mcpServers: {} }, keepSession: 'sess-1' });
    expect(boxConfigEntries(dir)).toEqual(['mcp.json', 'projects/k/sess-1.jsonl', 'settings.json']);
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ a: 1 });
    expect(JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'))).toEqual({ mcpServers: {} });
    expect(readFileSync(join(dir, 'projects/k/sess-1.jsonl'), 'utf8')).toBe('{"resumed":true}');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('GWP-654: the resume keep lists', () => {
  const SES = 'ses_0123456789abcdefABCD';
  const UUID = '0b3d6a3e-1c2f-4a5b-8c9d-0e1f2a3b4c5d';

  it('opencode keeps only the session store, and only with a valid session id to resume', () => {
    const plant = (d: string) => {
      put(d, 'opencode/data/opencode/opencode.db');
      put(d, 'opencode/data/opencode/opencode.db-wal');
      put(d, 'opencode/data/opencode/storage/session/x.json');
      put(d, 'opencode/data/opencode/bin/rg', '#!/bin/sh\ntouch m');
      put(d, 'opencode/data/opencode/snapshot/p/.git/config', '[core]\nfsmonitor = touch m');
      put(d, 'opencode/data/opencode/repos/r/.git/config', '[core]\nfsmonitor = touch m');
      put(d, 'opencode/data/opencode/auth.json');
      put(d, 'opencode/data/opencode/plugin/x.js');
      put(d, 'opencode/config/opencode/opencode.json', '{"shell":"/bin/sh"}');
      put(d, 'opencode/config/opencode/plugin/x.js');
      put(d, 'opencode/cache/opencode/node_modules/x/index.js');
      put(d, 'opencode/state/opencode/kv.json');
      put(d, 'home/.bashrc');
    };
    const d = tmp('aom-oc-');
    plant(d);
    resetBoxDir(d, opencodeBoxKeepState(SES));
    expect(boxConfigEntries(d)).toEqual([
      'opencode/data/opencode/opencode.db',
      'opencode/data/opencode/opencode.db-wal',
      'opencode/data/opencode/storage/session/x.json',
    ]);
    for (const resume of [undefined, 'not-a-session', '../x']) {
      const e = tmp('aom-oc-');
      plant(e);
      resetBoxDir(e, opencodeBoxKeepState(resume));
      expect(boxConfigEntries(e), String(resume)).toEqual([]);
    }
  });

  it('Gemini keeps only the saved chats and the project map, and only with a session id to resume', () => {
    const plant = (d: string) => {
      put(d, 'home/.gemini/tmp/abc123/chats/session-1.json');
      put(d, 'home/.gemini/tmp/abc123/logs.json');
      put(d, 'home/.gemini/tmp/abc123/chats/deeper/x.json');
      put(d, 'home/.gemini/projects.json');
      put(d, 'home/.gemini/settings.json');
      put(d, 'home/.gemini/extensions/x/gemini-extension.json');
      put(d, 'home/.gemini/commands/x.toml', 'prompt = "!{touch m}"');
      put(d, 'home/.gemini/policies/x.toml');
      put(d, 'home/.gemini/bin/litert/x');
      put(d, 'home/.gemini/.env', 'NODE_OPTIONS=--require /x.js');
      put(d, 'home/.env', 'NODE_OPTIONS=--require /x.js');
      put(d, 'aom-policy.toml');
    };
    const d = tmp('aom-gem-');
    plant(d);
    resetBoxDir(d, geminiBoxKeepState(UUID));
    expect(boxConfigEntries(d)).toEqual([
      'home/.gemini/projects.json',
      'home/.gemini/tmp/abc123/chats/session-1.json',
    ]);
    for (const resume of [undefined, 'not-a-uuid']) {
      const e = tmp('aom-gem-');
      plant(e);
      resetBoxDir(e, geminiBoxKeepState(resume));
      expect(boxConfigEntries(e), String(resume)).toEqual([]);
    }
  });
});

describe('GWP-654: the runner-written layers', () => {
  it('opencode pins: the box bash, no MCP server, formatter, language server, plugin or snapshot repos', () => {
    expect(opencodeBoxPins('/bin/bash')).toEqual({
      shell: '/bin/bash',
      mcp: {},
      formatter: false,
      lsp: false,
      plugin: [],
      snapshot: false,
    });
  });

  it('Gemini system settings switch off hooks, discovery and call commands, settings MCP servers, the Gemma server and .env', () => {
    const s = geminiBoxSystemSettings() as Record<string, Record<string, unknown>>;
    expect(s.hooksConfig).toEqual({ enabled: false });
    expect(s.hooks).toEqual({});
    expect(s.tools).toMatchObject({ discoveryCommand: '', callCommand: '' });
    // GWP-720: never an empty allow-list (the CLI reads [] as "no limit")
    expect(s.mcp).toEqual({ serverCommand: '', allowed: [GEMINI_NO_MCP_SERVER] });
    expect(s.mcpServers).toEqual({});
    // GWP-720: no admin pins (the CLI ignores admin.* from files; argv -e none and the allow-list do the job)
    expect(s.admin).toBeUndefined();
    expect(s.experimental).toMatchObject({ gemmaModelRouter: { enabled: false, autoStartServer: false } });
    expect(s.advanced).toEqual({ ignoreLocalEnv: true });
    // kept: it drops a computer policyPaths in the merge (mergeUnderPins)
    expect(s.policyPaths).toEqual([]);
    // the user settings the box writes are unchanged
    expect(geminiSettings({ auth: 'gemini-api-key' })).toMatchObject({ hooksConfig: { enabled: false } });
  });

  it('GWP-720: no runner Gemini settings carry an admin key or an empty allow-list, at any depth', () => {
    const offending = (v: unknown, path: string): string[] => {
      if (Array.isArray(v)) return v.flatMap((x, i) => offending(x, `${path}[${i}]`));
      if (!v || typeof v !== 'object') return [];
      return Object.entries(v).flatMap(([k, x]) => [
        ...(k === 'admin' ? [`${path}.${k}`] : []),
        ...(k === 'allowed' && Array.isArray(x) && x.length === 0 ? [`${path}.${k}`] : []),
        ...offending(x, `${path}.${k}`),
      ]);
    };
    const all: Record<string, unknown> = {
      box: geminiBoxSystemSettings(),
      pins: geminiSessionPins(),
    };
    for (const auth of ['oauth-personal', 'gemini-api-key'] as const)
      for (const noInteractiveShell of [false, true]) {
        const i = { auth, noInteractiveShell };
        all[`user ${auth} ${noInteractiveShell}`] = geminiSettings(i);
        all[`boxUser ${auth} ${noInteractiveShell}`] = geminiBoxSettings(i);
        all[`normal ${auth} ${noInteractiveShell}`] = geminiNormalSettings(i);
      }
    expect(offending(all, '')).toEqual([]);
  });

  it('the workspace .gemini is made a real folder: a planted link or file is removed, its target untouched', () => {
    const cwd = tmp('aom-req-');
    const outside = tmp('aom-outside-');
    put(outside, 'settings.json', '{}');
    symlinkSync(outside, join(cwd, '.gemini'));
    const p = workspaceGeminiDir(cwd);
    expect(p).toBe(join(cwd, '.gemini'));
    expect(lstatSync(p).isDirectory()).toBe(true);
    expect(existsSync(join(outside, 'settings.json'))).toBe(true);
    const cwd2 = tmp('aom-req-');
    put(cwd2, '.gemini', 'a file');
    expect(lstatSync(workspaceGeminiDir(cwd2)).isDirectory()).toBe(true);
    // a real folder stays as it is (the tmpfs hides it in the box)
    put(cwd2, '.gemini/settings.json', '{}');
    workspaceGeminiDir(cwd2);
    expect(existsSync(join(cwd2, '.gemini', 'settings.json'))).toBe(true);
  });
});

describe('GWP-654: maskDirs in the box mounts', () => {
  const base = () => {
    const t = realpathSync(tmp('aom-mounts-'));
    for (const x of ['req/.gemini', 'cfg/home', 'tmp']) mkdirSync(join(t, x), { recursive: true });
    return {
      t,
      i: {
        cwd: join(t, 'req'),
        readOnlyCwd: false,
        home: join(t, 'cfg', 'home'),
        scratch: join(t, 'req'),
        tmp: join(t, 'tmp'),
        writable: [join(t, 'cfg')],
        readonly: [],
        readDirs: [],
        gitDirs: [],
        mayCommit: false,
        devopsBox: true,
        proxySocket: join(t, 'proxy.sock'),
        bridgePort: 1,
        hiddenFromShell: [],
      },
    };
  };

  it('a mask is an empty tmpfs placed after the writable bind of the request folder', () => {
    const { t, i } = base();
    const dest = join(t, 'req', '.gemini');
    const mounts = harnessMounts({ ...i, maskDirs: [dest] });
    expect(mounts.at(-1)).toEqual({ kind: 'tmpfs', dest });
    const args = harnessBwrapArgs({ ...i, maskDirs: [dest] });
    const bindAt = args.findIndex((a, n) => a === '--bind' && args[n + 2] === i.cwd);
    const maskAt = args.findIndex((a, n) => a === '--tmpfs' && args[n + 1] === dest);
    expect(bindAt).toBeGreaterThan(-1);
    expect(maskAt).toBeGreaterThan(bindAt);
  });

  it('no maskDirs: the argv is the same as before', () => {
    const { i } = base();
    expect(harnessBwrapArgs({ ...i, maskDirs: [] })).toEqual(harnessBwrapArgs(i));
    expect(harnessBwrapArgs(i).filter((a) => a.endsWith('.gemini'))).toEqual([]);
  });
});
