import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IntegrationSessionMsg } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { RunnerConfigSchema, saveConfig } from '../src/config.ts';
import {
  ClaudeCodeIntegration,
  findSetupToken,
  isWholeSetupToken,
  parseSetupToken,
} from '../src/integrations/claude-code.ts';
import { headlessEnv } from '../src/integrations/headless.ts';
import { LoginSession, type LoginSpec } from '../src/integrations/session.ts';
import { cleanTerminal } from '../src/integrations/terminal.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { fakeExec, ScriptedLogin } from './integrations-helpers.ts';

cleanupTmp();

/** A synthetic token with 95 characters after the prefix, like a real one. */
const BODY = `${'Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7_-'.repeat(3)}xY9zA8Q7`;
const TOKEN = `sk-ant-oat01-${BODY}`;
const AFTER = '\r\n\r\nStore this token securely. You will not see it again.\r\n';

const tr = (raw: string, ended = false) => {
  const text = cleanTerminal(raw);
  return { raw, text, sinceInput: text, inputs: 1, ended };
};

/** `s` cut into lines of `width` characters, as a narrow terminal shows it. */
const wrap = (s: string, width: number): string =>
  s.match(new RegExp(`.{1,${width}}`, 'g'))?.join('\r\n') ?? s;

describe('the whole setup token, however the terminal drew it', () => {
  it('the test token has the real shape', () => {
    expect(BODY.length).toBe(95);
    expect(isWholeSetupToken(TOKEN)).toBe(true);
    expect(isWholeSetupToken(TOKEN.slice(0, 50))).toBe(false);
  });

  it('wrapped at 80 columns across two lines', () => {
    const r = parseSetupToken(tr(`Your OAuth token:\r\n${wrap(TOKEN, 80)}${AFTER}`));
    expect(r).toEqual({ done: true, secrets: [TOKEN] });
  });

  it('interleaved with carriage returns, erase-line, column-1 moves and OSC sequences', () => {
    const [a, b] = [TOKEN.slice(0, 70), TOKEN.slice(70)];
    const raw = `\x1b]0;claude\x07\x1b[2K\x1b[1G  ${a}\r\n\x1b[2K${b}\x1b]8;;\x07${AFTER}`;
    expect(parseSetupToken(tr(raw)).secrets).toEqual([TOKEN]);
  });

  it('indented by the Ink screen, and redrawn twice: the last one counts, once', () => {
    const screen = `   ${wrap(TOKEN, 60).split('\r\n').join('\r\n   ')}${AFTER}`;
    expect(parseSetupToken(tr(screen + screen)).secrets).toEqual([TOKEN]);
  });

  it('a token at the very end of a running CLI waits for more; once the CLI ended it is taken', () => {
    expect(findSetupToken(cleanTerminal(`x\r\n${TOKEN}\r\n`), false)).toEqual({ pending: true });
    expect(findSetupToken(cleanTerminal(`x\r\n${TOKEN}\r\n`), true)).toEqual({ token: TOKEN });
    expect(parseSetupToken(tr(`x\r\n${TOKEN.slice(0, 40)}`))).toEqual({});
  });

  it('a token that ended cut short is a failure; help text with a placeholder is not a token', () => {
    const cut = `sk-ant-oat01-${BODY.slice(0, 30)}`;
    expect(findSetupToken(cleanTerminal(`${cut}${AFTER}`), false)).toEqual({ partial: true });
    expect(parseSetupToken(tr(`${cut}${AFTER}`)).failed).toMatch(/cut short, so nothing was saved/);
    expect(findSetupToken('export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...', true)).toBeUndefined();
  });
});

function setup() {
  const dir = tmp('aom-token-');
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
  let probed = 0;
  const env = headlessEnv(paths, {
    exec: fakeExec().exec,
    runnerUserMode: () => 'current',
    sessionCwd: join(dir, 'tmp', 'integrations'),
  });
  env.claude = {
    ...env.claude,
    probe: async () => {
      probed += 1;
      return 'unknown';
    },
    afterChange: async () => undefined,
  };
  return { env, paths, a: new ClaudeCodeIntegration(env), probed: () => probed };
}

async function session(
  spec: LoginSpec,
  drive: (p: ScriptedLogin, msgs: IntegrationSessionMsg[]) => Promise<void> | void,
) {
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
  await drive(proc, msgs);
  await s.ended;
  return msgs;
}

describe('a session saves only a whole token', () => {
  it('a token that arrives in three chunks: no "done" before the end, the whole token saved', async () => {
    const t = setup();
    const spec = (await t.a.begin('', 'setup_token')) as LoginSpec;
    const msgs = await session(spec, async (p, seen) => {
      p.feed(`Your OAuth token:\r\n${TOKEN.slice(0, 30)}`);
      p.feed(TOKEN.slice(30, 70));
      expect(seen.some((m) => m.state === 'completing')).toBe(false);
      p.feed(TOKEN.slice(70));
      p.feed(AFTER);
      p.exit(0);
    });
    expect(msgs[msgs.length - 1]?.state).toBe('connected');
    expect(t.env.claudeStore.load()?.oauthToken).toBe(TOKEN);
  });

  it('only part of a token printed: the session fails and nothing is stored', async () => {
    const t = setup();
    const spec = (await t.a.begin('', 'setup_token')) as LoginSpec;
    const msgs = await session(spec, (p) => {
      p.feed(`Your OAuth token:\r\nsk-ant-oat01-${BODY.slice(0, 30)}`);
      p.exit(0);
    });
    const end = msgs[msgs.length - 1];
    expect(end?.state).toBe('failed');
    expect(end?.error).toMatch(/cut short/);
    expect(t.env.claudeStore.load()).toBeUndefined();
    expect(existsSync(t.paths.secrets) ? readdirSync(t.paths.secrets) : []).toEqual([]);
  });

  it('finish never saves a cut-short token, even when one reached the secrets', async () => {
    const t = setup();
    const spec = (await t.a.begin('', 'setup_token')) as LoginSpec;
    const cut = `sk-ant-oat01-${BODY.slice(0, 30)}`;
    const r = await spec.finish({ exitCode: 0, transcript: tr(`${cut}${AFTER}`, true), secrets: [cut] });
    expect(r).toMatchObject({ error: expect.stringMatching(/cut short/) });
    expect(t.env.claudeStore.load()).toBeUndefined();
    // the longest whole one wins over a shorter first match
    const ok = await spec.finish({ exitCode: 0, transcript: tr(AFTER, true), secrets: [cut, TOKEN] });
    expect(ok).toMatchObject({ kind: 'claude-code' });
    expect(t.env.claudeStore.load()?.oauthToken).toBe(TOKEN);
  });

  it('a cut-short token pasted on the page is refused before the probe, nothing saved', async () => {
    const t = setup();
    const r = await t.a.connect('', 'oauth_token', { oauthToken: `sk-ant-oat01-${BODY.slice(0, 30)}` });
    expect(r).toMatchObject({ error: expect.stringMatching(/cut short/), code: 'failed' });
    expect(t.probed()).toBe(0);
    expect(t.env.claudeStore.load()).toBeUndefined();
  });
});
