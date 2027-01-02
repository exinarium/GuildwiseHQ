import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, signedIn, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-49 AC 7: the policy a session ends up with (the shared settings file merged with the file passed as `--settings`,
 * lists as sets) is the same as before the per-session settings change. The fixtures were recorded with the unchanged
 * adapter; set UPDATE_GOLDEN=1 to record again. Entries that depend on the host (its home, tmp dir, tool folders) are
 * left out: the change never touches the builders that produce them.
 */
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const FIXTURES = join(import.meta.dirname, 'fixtures', 'session-policy');
const role = (key: string) => {
  const r = BUILTIN_ROLES.find((x) => x.key === key);
  if (!r) throw new Error(`role ${key}`);
  return r;
};

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function merge(a: Json | undefined, b: Json | undefined): Json | undefined {
  if (b === undefined) return a;
  if (a === undefined) return b;
  if (Array.isArray(a) && Array.isArray(b))
    return [...new Set([...a, ...b].map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: { [k: string]: Json } = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = merge(a[k], v) as Json;
    return out;
  }
  return b;
}

const QUOTED = /'[^']*'/g;
function normalise(v: Json, t: string): Json {
  if (typeof v === 'string')
    return v
      .split(t)
      .join('<T>')
      .replace(QUOTED, (q) => (q.includes('<T>') ? q : "'<x>'"));
  if (Array.isArray(v)) {
    const items = v.map((x) => normalise(x, t));
    const kept = items.filter((x) => typeof x !== 'string' || x.includes('<T>') || !x.includes('/'));
    return kept.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(x, t)]));
  return v;
}

/** The policy Claude Code would end up with: the shared user file merged with the `--settings` file, if any. */
export function effectivePolicy(configDir: string, flagCopy: string): Json {
  const shared = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')) as Json;
  const flag = existsSync(flagCopy) ? (JSON.parse(readFileSync(flagCopy, 'utf8')) as Json) : undefined;
  return merge(shared, flag) as Json;
}

async function record(name: string) {
  const t = tmp();
  const bin = join(t, 'fakeclaude');
  writeFileSync(
    bin,
    `#!/bin/sh\nprev=\nfor a in "$@"; do [ "$prev" = --settings ] && cp "$a" "${join(t, 'flag.json')}"; prev=$a; done\necho '{"type":"system"}'\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  const paths = runnerPaths(join(t, 'data'));
  const devops = name.startsWith('devops');
  const roleKey = name.includes('ceo')
    ? 'ceo'
    : (name.split('-').find((x) => ['builder', 'reviewer', 'tester'].includes(x)) ?? 'builder');
  const sandbox = await ensureSandbox(paths, A, 'Ada');
  const cfg = ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'best_effort' });
  // the recorded policy is the one of Claude Code's own sandbox: the session stays on that launch path
  const adapter = new ClaudeCodeAdapter(cfg, paths, signedIn(cfg, paths, { agentBox: false }));
  const cwd = join(paths.root, 'worktrees', 'P4-98eeafb0', 'P4-3');
  mkdirSync(cwd, { recursive: true });
  const readDir = join(paths.root, 'worktrees', 'P4-98eeafb0', 'P4-4');
  mkdirSync(readDir, { recursive: true });
  const envDir = join(paths.root, 'session-env', 'x-1.aaaa1111');
  mkdirSync(envDir, { recursive: true, mode: 0o700 });
  const agent = {
    agentId: A,
    name: 'Ada',
    roleKey,
    seniority: 'senior',
    runtime: 'claude-code',
    model: 'sonnet',
    skills: [],
    permissions: role(roleKey === 'ceo' ? 'ceo' : devops ? 'devops' : roleKey).permissions,
    isDevops: devops,
  };
  const env = { AOM_IPC_URL: 'http://127.0.0.1:45319', AOM_SHIFT_ENV_FILE: join(envDir, 'env.json') };
  const common = { sandbox, cwd, env, agent, readDirs: [readDir] };
  const chat = name.includes('chat') || name.includes('mention') || name.includes('review-run');
  process.env.AOM_CLAUDE_SMOKE = '1';
  try {
    const s = chat
      ? await adapter.startChat({
          chatId: 'c1',
          orgId: 'o1',
          message: 'hi',
          readOnly: !name.includes('mention'),
          ...common,
          ...(name.includes('mention') ? { work: true } : {}),
          ...(name.includes('review-run') ? { reviewRun: { kind: 'plan', repoDir: cwd } } : {}),
          ...(name.includes('box') ? { devopsBox: true } : {}),
        } as never)
      : await adapter.start({
          shiftId: 's1',
          prompt: 'go',
          instructionsMarkdown: '',
          addDirs: [],
          maxShiftMinutes: 5,
          ...common,
        } as never);
    for await (const _ of s.events());
  } finally {
    delete process.env.AOM_CLAUDE_SMOKE;
  }
  return normalise(effectivePolicy(sandbox.configDir, join(t, 'flag.json')), t);
}

const CASES = [
  'shift-builder',
  'shift-reviewer',
  'shift-tester',
  'shift-ceo',
  'chat-reviewer',
  'chat-ceo',
  'mention-builder',
  'devops-shift',
  'devops-chat',
];

describe('the per-session policy equals the policy recorded before the per-session settings change', () => {
  for (const name of CASES) {
    it(name, async () => {
      const got = await record(name);
      const file = join(FIXTURES, `${name}.json`);
      if (process.env.UPDATE_GOLDEN === '1' || !existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(got, null, 2)}\n`);
      }
      expect(got).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    });
  }
});
