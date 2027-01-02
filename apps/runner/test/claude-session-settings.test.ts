import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  AGENT_WIDE_CLAUDE_SETTINGS,
  AOM_SESSIONS_DIR,
  geminiInstructionsName,
  isLiveSessionDir,
  isLiveSessionSettings,
  openOwnSessionDir,
  openSessionDir,
  SESSION_SETTINGS_DIR,
  sweepSessionDirs,
  sweepSessionSettings,
  writeAgentWideSettings,
} from '../src/adapters/claude-session-settings.ts';
import type { RuntimeSession } from '../src/adapters/types.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, signedIn, tmp, waitUntil } from './helpers.ts';

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(`role ${key}`);
  return r;
};

describe('the per-session settings folders', () => {
  it('open a private folder per session, never the same twice, and remove it idempotently', () => {
    const cfg = join(tmp(), 'claude');
    const a = openOwnSessionDir(cfg, 'chat-1');
    const b = openOwnSessionDir(cfg, 'chat-1');
    expect(a.dir).not.toBe(b.dir);
    expect(dirname(a.dir)).toBe(join(cfg, SESSION_SETTINGS_DIR));
    expect(isLiveSessionSettings(a.dir)).toBe(true);
    expect(existsSync(a.dir)).toBe(true);
    a.remove();
    a.remove();
    expect(existsSync(a.dir)).toBe(false);
    expect(isLiveSessionSettings(a.dir)).toBe(false);
    expect(existsSync(b.dir)).toBe(true);
    b.remove();
  });

  it('replace a stale full-policy shared file with the agent-wide constant, and leave an equal file alone', () => {
    const cfg = tmp();
    const file = join(cfg, 'settings.json');
    writeFileSync(
      file,
      JSON.stringify({ permissions: { deny: ['x'] }, sandbox: { filesystem: { allowRead: ['/w1'] } } }),
    );
    writeAgentWideSettings(cfg);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(AGENT_WIDE_CLAUDE_SETTINGS);
    expect(readdirSync(cfg)).toEqual(['settings.json']);
    // equal content: no write at all (a running session sees no change event)
    const marker = new Date(1_000_000);
    utimesSync(file, marker, marker);
    writeAgentWideSettings(cfg);
    expect(statSync(file).mtimeMs).toBe(marker.getTime());
  });

  it('the sweep removes the leftovers of dead sessions under every config dir of every agent and keeps live ones', () => {
    const root = tmp();
    const agents = join(root, 'agents');
    const orphan = (agent: string, cfg: string, name: string) => {
      const d = join(agents, agent, cfg, SESSION_SETTINGS_DIR, name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'settings.json'), '{}');
      return d;
    };
    const o1 = orphan('a1', 'claude', 'x.deadbeef');
    const o2 = orphan('a1', 'claude-acct-k', 'y.deadbeef');
    const o3 = orphan('a2', 'claude', 'z.deadbeef');
    const other = join(agents, 'a1', 'notconfig', SESSION_SETTINGS_DIR, 'keep.deadbeef');
    mkdirSync(other, { recursive: true });
    const live = openOwnSessionDir(join(agents, 'a1', 'claude'), 'live-1');
    expect(sweepSessionSettings(agents)).toBe(3);
    for (const d of [o1, o2, o3]) expect(existsSync(d)).toBe(false);
    expect(existsSync(live.dir)).toBe(true);
    expect(existsSync(other)).toBe(true);
    live.remove();
    expect(sweepSessionSettings(agents)).toBe(0);
    // a missing agents folder is not an error
    expect(sweepSessionSettings(join(root, 'nope'))).toBe(0);
  });

  it('the sweep covers the Gemini, Codex and opencode session folders, never a live one and never a link target', () => {
    const root = tmp();
    const agents = join(root, 'agents');
    const dead = (home: string, name: string) => {
      const d = join(agents, 'a1', home, AOM_SESSIONS_DIR, name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'settings.json'), '{}');
      return d;
    };
    const deadDirs = [
      dead('gemini', 'g.deadbeef'),
      dead('gemini-acct-k', 'g2.deadbeef'),
      dead('codex', 'c.deadbeef'),
      dead('codex-acct-k', 'c2.deadbeef'),
      dead('opencode', 'o.deadbeef'),
    ];
    // a dead Codex session home links to the shared login and rollouts
    const codexHome = join(agents, 'a1', 'codex');
    writeFileSync(join(codexHome, 'auth.json'), 'login');
    mkdirSync(join(codexHome, 'sessions'));
    writeFileSync(join(codexHome, 'sessions', 'rollout.jsonl'), 'r');
    symlinkSync(join('..', '..', 'auth.json'), join(deadDirs[2] as string, 'auth.json'));
    symlinkSync(join('..', '..', 'sessions'), join(deadDirs[2] as string, 'sessions'));
    // Gemini's per-session instructions: dead one goes, the live session's stays
    const dotGemini = join(agents, 'a1', 'gemini', '.gemini');
    mkdirSync(dotGemini, { recursive: true });
    writeFileSync(join(dotGemini, geminiInstructionsName('g.deadbeef')), 'dead');
    const liveG = openSessionDir(join(agents, 'a1', 'gemini', AOM_SESSIONS_DIR), 'live-g');
    writeFileSync(join(dotGemini, geminiInstructionsName(liveG.key)), 'live');
    writeFileSync(join(dotGemini, 'settings.json'), '{}');
    const liveC = openSessionDir(join(codexHome, AOM_SESSIONS_DIR), 'live-c');
    const liveO = openSessionDir(join(agents, 'a1', 'opencode', AOM_SESSIONS_DIR), 'live-o');
    expect(isLiveSessionDir(liveC.dir)).toBe(true);
    expect(sweepSessionDirs(agents)).toBe(deadDirs.length + 1);
    for (const d of deadDirs) expect(existsSync(d)).toBe(false);
    expect(existsSync(join(dotGemini, geminiInstructionsName('g.deadbeef')))).toBe(false);
    for (const l of [liveG, liveC, liveO]) expect(existsSync(l.dir)).toBe(true);
    expect(readFileSync(join(dotGemini, geminiInstructionsName(liveG.key)), 'utf8')).toBe('live');
    expect(existsSync(join(dotGemini, 'settings.json'))).toBe(true);
    // the link targets survive
    expect(readFileSync(join(codexHome, 'auth.json'), 'utf8')).toBe('login');
    expect(readFileSync(join(codexHome, 'sessions', 'rollout.jsonl'), 'utf8')).toBe('r');
    for (const l of [liveG, liveC, liveO]) l.remove();
    expect(sweepSessionDirs(agents)).toBe(1); // the live Gemini session's instructions file, now dead
  });
});

describe('two sessions of one agent that run at the same time', () => {
  /** A fake claude that copies its own settings folder, then waits until `release-<prompt>` exists. */
  async function setup() {
    const t = tmp();
    const bin = join(t, 'fakeclaude');
    writeFileSync(
      bin,
      `#!/bin/sh
prev=
for a in "$@"; do
  if [ "$prev" = --settings ]; then
    mkdir -p "${t}/own-$2"; cp -R "$(dirname "$a")/." "${t}/own-$2/"; printf '%s\\n' "$a" > "${t}/path-$2"
  fi
  if [ "$prev" = --agents ]; then printf '%s\\n' "$a" > "${t}/agents-$2"; fi
  prev=$a
done
: > "${t}/started-$2"
while [ ! -e "${t}/release-$2" ]; do sleep 0.05; done
echo '{"type":"system"}'
exit 0
`,
    );
    chmodSync(bin, 0o755);
    const paths = runnerPaths(join(t, 'data'));
    const sandbox = await ensureSandbox(paths, A, 'Ada');
    const cfg = ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'best_effort' });
    // the own-sandbox launch path (Linux sessions otherwise run in the runner's box)
    const adapter = new ClaudeCodeAdapter(cfg, paths, signedIn(cfg, paths, { agentBox: false }));
    const wt = (name: string) => {
      const d = join(paths.root, 'worktrees', 'P4-98eeafb0', name);
      mkdirSync(d, { recursive: true });
      return d;
    };
    const agent = (roleKey: string) => ({
      agentId: A,
      name: 'Ada',
      roleKey,
      seniority: 'senior',
      runtime: 'claude-code',
      model: 'sonnet',
      skills: [],
      permissions: role(roleKey).permissions,
      isDevops: false,
    });
    const shift = (tag: string, cwd: string, readDir: string, over: object = {}) =>
      adapter.start({
        shiftId: tag,
        prompt: tag,
        instructionsMarkdown: '',
        cwd,
        sandbox,
        addDirs: [],
        readDirs: [readDir],
        env: {},
        maxShiftMinutes: 5,
        agent: agent('builder'),
        ...over,
      } as never);
    const chat = (tag: string, cwd: string, readDir: string, over: object = {}) =>
      adapter.startChat({
        chatId: tag,
        orgId: 'o1',
        message: tag,
        cwd,
        sandbox,
        readDirs: [readDir],
        env: {},
        readOnly: true,
        agent: agent('reviewer'),
        ...over,
      } as never);
    const release = (tag: string) => writeFileSync(join(t, `release-${tag}`), '');
    const started = (tag: string) => waitUntil(() => existsSync(join(t, `started-${tag}`)));
    const drain = async (s: RuntimeSession) => {
      for await (const _ of s.events());
    };
    const own = (tag: string) => readFileSync(join(t, `own-${tag}`, 'settings.json'), 'utf8');
    const ownPath = (tag: string) => readFileSync(join(t, `path-${tag}`), 'utf8').trim();
    const shared = () => JSON.parse(readFileSync(join(sandbox.configDir, 'settings.json'), 'utf8'));
    const sessionsDir = join(sandbox.configDir, SESSION_SETTINGS_DIR);
    return {
      t,
      paths,
      sandbox,
      adapter,
      wt,
      shift,
      chat,
      release,
      started,
      drain,
      own,
      ownPath,
      shared,
      sessionsDir,
    };
  }

  it('a chat and a shift on different worktrees keep their own read dirs and worktree rules for their whole life', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const w1 = s.wt('P4-1');
      const r1 = s.wt('R-one');
      const w2 = s.wt('P4-2');
      const r2 = s.wt('R-two');
      const a = await s.chat('chat-a', w1, r1);
      await s.started('chat-a');
      const aBefore = s.own('chat-a');
      const aPath = s.ownPath('chat-a');
      const b = await s.shift('shift-b', w2, r2);
      await s.started('shift-b');

      // A is still running: its file is byte-identical and still names only its own folders
      expect(readFileSync(aPath, 'utf8')).toBe(aBefore);
      expect(aBefore).toContain(w1);
      expect(aBefore).toContain(r1);
      expect(aBefore).not.toContain(w2);
      expect(aBefore).not.toContain(r2);
      const bText = s.own('shift-b');
      expect(bText).toContain(w2);
      expect(bText).toContain(r2);
      expect(bText).not.toContain(w1);
      expect(bText).not.toContain(r1);
      // each command line points at its own file, under the config dir's session folder
      expect(s.ownPath('shift-b')).not.toBe(aPath);
      for (const p of [aPath, s.ownPath('shift-b')]) expect(p.startsWith(`${s.sessionsDir}/`)).toBe(true);
      // the shared file holds no per-session value
      expect(s.shared()).toEqual(AGENT_WIDE_CLAUDE_SETTINGS);
      expect(JSON.stringify(s.shared())).not.toMatch(/P4-1|P4-2|R-one|R-two/);

      s.release('shift-b');
      await s.drain(b);
      // B ended: A's file is untouched and still there
      expect(readFileSync(aPath, 'utf8')).toBe(aBefore);
      s.release('chat-a');
      await s.drain(a);
      expect(readdirSync(s.sessionsDir)).toEqual([]);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('a chat started during a shift keeps the shift own instructions and MCP file; no shared CLAUDE.md or mcp.json', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      // an earlier version's shared files: removed at the start, never read again
      writeFileSync(join(s.sandbox.configDir, 'CLAUDE.md'), 'stale shared instructions');
      writeFileSync(join(s.sandbox.configDir, 'mcp.json'), '{"mcpServers":{"stale":{}}}');
      const a = await s.shift('shift-a', s.wt('P4-1'), s.wt('R-one'), {
        instructionsMarkdown: '# Shift A\n',
      });
      await s.started('shift-a');
      const aOwn = dirname(s.ownPath('shift-a'));
      const aInstr = join(aOwn, 'instructions.md');
      const aMcp = join(aOwn, 'mcp.json');
      // byte-equal to the text the start carried, private like the settings
      expect(readFileSync(aInstr, 'utf8')).toBe('# Shift A\n');
      expect(statSync(aInstr).mode & 0o777).toBe(0o600);
      expect(existsSync(join(s.sandbox.configDir, 'CLAUDE.md'))).toBe(false);
      const aMcpText = readFileSync(aMcp, 'utf8');
      const b = await s.chat('chat-b', s.wt('P4-2'), s.wt('R-two'), { instructionsMarkdown: '# Chat B\n' });
      await s.started('chat-b');
      const bOwn = dirname(s.ownPath('chat-b'));
      expect(bOwn).not.toBe(aOwn);
      expect(readFileSync(join(bOwn, 'instructions.md'), 'utf8')).toBe('# Chat B\n');
      // the chat ends first: the shift's files are byte-identical and still there, the chat's are gone
      s.release('chat-b');
      await s.drain(b);
      expect(existsSync(bOwn)).toBe(false);
      expect(readFileSync(aInstr, 'utf8')).toBe('# Shift A\n');
      expect(readFileSync(aMcp, 'utf8')).toBe(aMcpText);
      // the per-session files lie under the config dir (its Edit deny and shell masks cover them)
      for (const f of [aInstr, aMcp]) expect(f.startsWith(`${s.sessionsDir}/`)).toBe(true);
      expect(existsSync(join(s.sandbox.configDir, 'CLAUDE.md'))).toBe(false);
      s.release('shift-a');
      await s.drain(a);
      expect(readdirSync(s.sessionsDir)).toEqual([]);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('two shifts of one agent get different files, and different --agents files when subagents are granted', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const sub = {
        name: 'sample-analyst',
        handle: 'sample:analyst',
        description: 'd',
        prompt: 'p',
        tools: ['Read'],
        model: 'haiku',
        profile: 'read_only',
      };
      const a = await s.shift('shift-a', s.wt('P4-1'), s.wt('R-one'), { subagents: [sub] });
      await s.started('shift-a');
      const aBefore = s.own('shift-a');
      const b = await s.shift('shift-b', s.wt('P4-2'), s.wt('R-two'), { subagents: [sub] });
      await s.started('shift-b');
      expect(s.ownPath('shift-a')).not.toBe(s.ownPath('shift-b'));
      const agentsA = readFileSync(join(s.t, 'agents-shift-a'), 'utf8').trim();
      const agentsB = readFileSync(join(s.t, 'agents-shift-b'), 'utf8').trim();
      expect(agentsA).not.toBe(agentsB);
      expect(agentsA.startsWith(`${s.sessionsDir}/`)).toBe(true);
      expect(agentsB.startsWith(`${s.sessionsDir}/`)).toBe(true);
      // B's start did not change A's guard folder or its running-subagent folder
      expect(existsSync(dirname(agentsA))).toBe(true);
      expect(existsSync(join(dirname(agentsA), 'subagent-live'))).toBe(true);
      expect(readFileSync(s.ownPath('shift-a'), 'utf8')).toBe(aBefore);
      for (const [tag, run] of [
        ['shift-a', a],
        ['shift-b', b],
      ] as const) {
        s.release(tag);
        await s.drain(run);
      }
      expect(readdirSync(s.sessionsDir)).toEqual([]);
      expect(s.shared()).toEqual(AGENT_WIDE_CLAUDE_SETTINGS);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('the shared file is the constant after a start, also when an earlier version left a full policy in it', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      mkdirSync(s.sandbox.configDir, { recursive: true });
      writeFileSync(
        join(s.sandbox.configDir, 'settings.json'),
        JSON.stringify({
          sandbox: { filesystem: { allowRead: ['/old/worktree'] } },
          permissions: { allow: ['Bash'] },
        }),
      );
      const a = await s.shift('shift-a', s.wt('P4-1'), s.wt('R-one'));
      await s.started('shift-a');
      expect(s.shared()).toEqual(AGENT_WIDE_CLAUDE_SETTINGS);
      s.release('shift-a');
      await s.drain(a);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('a chat started during a shift never changes or removes the shift skills; each keeps only its own grant', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const skill = (name: string, body = 'body') => ({
        name,
        files: { 'SKILL.md': `---\nname: ${name}\ndescription: d\n---\n${body}\n` },
      });
      const skillsDir = join(s.sandbox.configDir, 'skills');
      const names = () => (existsSync(skillsDir) ? readdirSync(skillsDir).sort() : []);
      const text = (n: string) => readFileSync(join(skillsDir, n, 'SKILL.md'), 'utf8');
      const guard = (tag: string) =>
        JSON.parse(readFileSync(join(s.t, `own-${tag}`, 'skill-guard.json'), 'utf8')).allowed;
      const a = await s.shift('shift-a', s.wt('P4-1'), s.wt('R-one'), {
        grantedSkills: [skill('sa'), skill('same')],
      });
      await s.started('shift-a');
      const saText = text('sa');
      const sameText = text('same');
      // the chat grants its own skill and the same name with other content
      const b = await s.chat('chat-b', s.wt('P4-2'), s.wt('R-two'), {
        grantedSkills: [skill('sb'), skill('same', 'other')],
      });
      await s.started('chat-b');
      expect(names()).toEqual(['sa', 'same', 'sb']);
      expect(text('sa')).toBe(saText);
      expect(text('same')).toBe(sameText);
      // each session's guard allows only what it got: the conflicting skill is refused to the chat
      expect(guard('shift-a')).toEqual(['sa', 'same']);
      expect(guard('chat-b')).toEqual(['sb']);
      // the chat ends first: only its skill goes
      s.release('chat-b');
      await s.drain(b);
      expect(names()).toEqual(['sa', 'same']);
      expect(text('sa')).toBe(saText);
      expect(text('same')).toBe(sameText);
      // a chat that is stopped, and one whose start fails, leave the shift's skills too
      const c = await s.chat('chat-c', s.wt('P4-3'), s.wt('R-three'), { grantedSkills: [skill('sc')] });
      await s.started('chat-c');
      expect(names()).toEqual(['sa', 'same', 'sc']);
      await c.stop('test');
      await s.drain(c);
      expect(names()).toEqual(['sa', 'same']);
      const link = (s.adapter as any).linkCredentials;
      (s.adapter as any).linkCredentials = () => {
        throw new Error('no credentials');
      };
      await expect(
        s.chat('chat-d', s.wt('P4-3'), s.wt('R-three'), { grantedSkills: [skill('sd')] }),
      ).rejects.toThrow('no credentials');
      (s.adapter as any).linkCredentials = link;
      expect(names()).toEqual(['sa', 'same']);
      s.release('shift-a');
      await s.drain(a);
      expect(names()).toEqual([]);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('skills a crashed session held go at the next start; a live session skills stay', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      const skill = (name: string) => ({ name, files: { 'SKILL.md': `---\nname: ${name}\n---\n` } });
      const skillsDir = join(s.sandbox.configDir, 'skills');
      const a = await s.shift('shift-a', s.wt('P4-1'), s.wt('R-one'), { grantedSkills: [skill('live')] });
      await s.started('shift-a');
      // left by a session of a runner that crashed: its folder and manifest, and its skill in the shared folder
      const dead = join(s.sessionsDir, 'crashed.0000aaaa');
      mkdirSync(dead, { recursive: true });
      writeFileSync(join(dead, 'skills.json'), JSON.stringify([{ name: 'orphan', hash: 'x' }]));
      mkdirSync(join(skillsDir, 'orphan'), { recursive: true });
      writeFileSync(join(skillsDir, 'orphan', 'SKILL.md'), 'crashed');
      // the sweep (runner start) removes the dead folder, the next start its skill
      expect(sweepSessionDirs(s.paths.agents)).toBe(1);
      const b = await s.chat('chat-b', s.wt('P4-2'), s.wt('R-two'), { grantedSkills: [skill('next')] });
      await s.started('chat-b');
      expect(readdirSync(skillsDir).sort()).toEqual(['live', 'next']);
      for (const [tag, run] of [
        ['chat-b', b],
        ['shift-a', a],
      ] as const) {
        s.release(tag);
        await s.drain(run);
      }
      expect(existsSync(skillsDir)).toBe(false);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });

  it('the own files are removed when the session ends, when it is stopped, and when the start fails', async () => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await setup();
      // normal end
      const a = await s.chat('chat-a', s.wt('P4-1'), s.wt('R-one'));
      await s.started('chat-a');
      expect(readdirSync(s.sessionsDir)).toHaveLength(1);
      s.release('chat-a');
      await s.drain(a);
      expect(readdirSync(s.sessionsDir)).toEqual([]);

      // stopped while running
      const b = await s.shift('shift-b', s.wt('P4-2'), s.wt('R-two'));
      await s.started('shift-b');
      expect(readdirSync(s.sessionsDir)).toHaveLength(1);
      await b.stop('test');
      await s.drain(b);
      expect(readdirSync(s.sessionsDir)).toEqual([]);

      // start failure, after the own file was written (the credentials cannot be linked)
      (s.adapter as any).linkCredentials = () => {
        throw new Error('no credentials');
      };
      await expect(s.shift('shift-c', s.wt('P4-3'), s.wt('R-three'))).rejects.toThrow('no credentials');
      await expect(s.chat('chat-d', s.wt('P4-3'), s.wt('R-three'))).rejects.toThrow('no credentials');
      expect(readdirSync(s.sessionsDir)).toEqual([]);
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  });
});
