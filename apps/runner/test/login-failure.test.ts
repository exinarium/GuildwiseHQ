import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationSessionMsg } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { RunnerConfigSchema, saveConfig } from '../src/config.ts';
import { ClaudeCodeIntegration } from '../src/integrations/claude-code.ts';
import { headlessEnv } from '../src/integrations/headless.ts';
import {
  claudeNextStep,
  exitReason,
  FAILURE_LIMIT,
  failureMessage,
} from '../src/integrations/login-failure.ts';
import { LoginSession, type LoginSpec } from '../src/integrations/session.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { fakeExec, ScriptedLogin, until } from './integrations-helpers.ts';

cleanupTmp();

// a secret of another shape (an API key): never a sign-in token, never shown
const FAKE_TOKEN = `sk-ant-api03-${'Qw3rTy7UiOp9'.repeat(8)}`;
const SOCKET_ERR = 'script: tcgetattr/ioctl: Operation not supported on socket';
const NOISE = `${SOCKET_ERR}\r\nsaw ${FAKE_TOKEN} and https://claude.com/cai/oauth/authorize?code=abc123&state=s\r\n`;

const nextSteps = (m: string) => m.match(/Next:/g)?.length ?? 0;

describe('exitReason: the real reason, without secrets', () => {
  it('names the exit code and the last meaningful output, with no token, code or link', () => {
    const r = exitReason({ what: 'claude setup-token', exitCode: 1, text: NOISE });
    expect(r).toContain('claude setup-token stopped (exit code 1)');
    expect(r).toContain('Operation not supported on socket');
    expect(r).not.toContain(FAKE_TOKEN);
    expect(r).not.toContain('Qw3rTy7UiOp9');
    expect(r).not.toContain('abc123');
    expect(r).not.toContain('https://');
  });

  it('a signal, a silent exit and a clean exit without a token each say so', () => {
    expect(exitReason({ what: 'x', exitCode: 1, signal: 'SIGTERM', text: '' })).toBe(
      'x stopped by SIGTERM: it printed nothing',
    );
    expect(exitReason({ what: 'x', exitCode: 0, text: '\x1b[2K\r\n╭──╮\r\n' })).toBe(
      'x ended without printing a token: it printed nothing',
    );
  });

  it('a wrapped token piece on its own line is dropped', () => {
    const r = exitReason({ what: 'x', exitCode: 2, text: `Bad thing happened\r\n${'Ab9_'.repeat(10)}\r\n` });
    expect(r).toBe('x stopped (exit code 2): Bad thing happened');
  });
});

describe('failureMessage and claudeNextStep: one reason, one next step that fits', () => {
  it('one next step per platform', () => {
    expect(claudeNextStep('darwin')).toMatch(/^Next: open Terminal, run `claude setup-token`/);
    expect(claudeNextStep('win32')).toMatch(/^Next: open PowerShell/);
    expect(claudeNextStep('linux')).toMatch(/^Next: open a terminal/);
    for (const p of ['darwin', 'win32', 'linux'] as const) expect(nextSteps(claudeNextStep(p))).toBe(1);
  });

  it('a long reason is cut, the next step stays whole and the total fits the limit', () => {
    const next = claudeNextStep('darwin');
    const m = failureMessage(`The sign-in failed: ${'x'.repeat(500)}.`, next);
    expect(m.length).toBeLessThanOrEqual(FAILURE_LIMIT);
    expect(m.endsWith(next)).toBe(true);
    expect(failureMessage('Short.', next)).toBe(`Short. ${next}`);
  });
});

function adapter(platform: NodeJS.Platform) {
  const dir = tmp('aom-fail-');
  const paths = runnerPaths(dir);
  mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
  saveConfig(
    paths.config,
    RunnerConfigSchema.parse({
      serverUrl: 'http://x',
      workstationId: '22222222-2222-4222-8222-222222222222',
      runnerToken: 'aomr_x',
    }),
  );
  const env = headlessEnv(paths, {
    exec: fakeExec().exec,
    platform,
    runnerUserMode: () => 'current',
    sessionCwd: join(dir, 'tmp', 'integrations'),
  });
  return { env, a: new ClaudeCodeIntegration(env) };
}

async function runSession(spec: LoginSpec, drive: (p: ScriptedLogin) => void) {
  let proc: ScriptedLogin | undefined;
  const msgs: IntegrationSessionMsg[] = [];
  const s = new LoginSession(
    's1',
    'claude-code',
    '',
    spec,
    (sp) => {
      proc = new ScriptedLogin(sp);
      return proc;
    },
    (m) => void msgs.push(m),
    { settleMs: 50 },
  );
  s.start();
  if (!proc) throw new Error('no process');
  drive(proc);
  await s.ended;
  return msgs[msgs.length - 1] as IntegrationSessionMsg;
}

describe('claude setup-token through a session: the failure the person sees', () => {
  it('a child that exits at once: the reason and the exit code, no secret, ends with one Mac next step', async () => {
    const { a, env } = adapter('darwin');
    const spec = (await a.begin('', 'setup_token')) as LoginSpec;
    const end = await runSession(spec, (p) => {
      p.feed(NOISE);
      p.exit(1);
    });
    expect(end.state).toBe('failed');
    const m = end.error ?? '';
    expect(m).toContain('exit code 1');
    expect(m).toContain('Operation not supported on socket');
    expect(m).not.toContain('Qw3rTy7UiOp9');
    expect(m).not.toContain('abc123');
    expect(m).not.toContain('https://');
    expect(m.endsWith(claudeNextStep('darwin'))).toBe(true);
    expect(nextSteps(m)).toBe(1);
    expect(m.length).toBeLessThanOrEqual(FAILURE_LIMIT);
    expect(env.claudeStore.load()).toBeUndefined();
  });
});
