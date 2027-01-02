import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES, TURN_DROPPED, TURN_DROPPED_BEFORE, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { START_FAILURE, startFailure, startFailureOf } from '../src/adapters/start-failure.ts';
import type { ChatStartInput, RuntimeSession } from '../src/adapters/types.ts';
import { COMPARED_CODES, START_ERROR_TEXT, startErrorOf } from '../src/chat/start-error.ts';
import type { Logger } from '../src/log.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { FakeChatAdapter } from './owner-helpers.ts';

const REPO = join(import.meta.dirname, '../../..');
const enoent = () =>
  Object.assign(
    new Error("ENOENT: no such file or directory, open '/home/x/.aom-runner/agents/a/claude/settings.json'"),
    { code: 'ENOENT', errno: -2, syscall: 'open', path: '/home/x/.aom-runner/agents/a/claude/settings.json' },
  );
/** No path, no system error code, no stack line. */
const LEAK = /\/|\\|\bE[A-Z]{3,}\b|\n\s+at /;

describe('startErrorOf: what a person reads when a chat turn throws', () => {
  it('passes every stop reason the server compares through byte for byte', () => {
    for (const stopReason of [
      'cancelled',
      `${TURN_DROPPED.offline}: the connection dropped`,
      TURN_DROPPED.stopped,
      `${TURN_DROPPED_BEFORE.offline}: the connection dropped`,
      TURN_DROPPED_BEFORE.stopped,
    ])
      expect(startErrorOf(enoent(), { stopReason, runtime: 'claude-code' })).toEqual({
        kind: 'stopped',
        text: stopReason,
      });
  });

  it('keeps the codes the server compares (discovery isFinalFailure) and replaces only the text after them', () => {
    const discovery = readFileSync(join(REPO, 'apps/server/src/sessions/discovery.ts'), 'utf8');
    const matched = /\/\^\(([^)]*)\)\/i\.test/.exec(discovery)?.[1]?.split('|') ?? [];
    expect(matched.filter((c) => c !== 'cancel').sort()).toEqual([...COMPARED_CODES].sort());
    expect(
      startErrorOf(new Error('runtime_role_refused: the DevOps box needs bwrap at /usr/bin'), {
        runtime: 'codex',
      }),
    ).toEqual({
      kind: 'known',
      text: `runtime_role_refused: ${START_ERROR_TEXT.roleRefused('Codex')}`,
    });
    expect(startErrorOf(new Error('codex_role_refused: no harness'), { runtime: 'codex' })).toEqual({
      kind: 'known',
      text: 'codex_role_refused: This agent cannot hold this conversation with Codex. Choose another AI tool for the agent, then send your message again.',
    });
    expect(startErrorOf(new Error('runner_too_old: 1.2.0'), { runtime: 'codex' })).toEqual({
      kind: 'unknown',
      text: `runner_too_old: ${START_ERROR_TEXT.unknown}`,
    });
  });

  it('a full disk', () => {
    const err = Object.assign(new Error("ENOSPC: no space left on device, write '/tmp/x'"), {
      code: 'ENOSPC',
    });
    expect(startErrorOf(err, { runtime: 'mock' })).toEqual({
      kind: 'known',
      text: START_ERROR_TEXT.diskFull,
    });
  });

  it('each start failure code of the AI tools', () => {
    const of = (code: Parameters<typeof startFailure>[0], runtime = 'claude-code') =>
      startErrorOf(startFailure(code, 'the Claude Code sandbox is unavailable: bwrap missing'), { runtime })
        .text;
    expect(of(START_FAILURE.privateSpace)).toBe(
      "The private space that keeps Claude Code apart from the rest of the computer cannot start on the computer that runs this conversation. The Guildwise app's log on that computer says what is missing; once that is fixed, send your message again.",
    );
    expect(of(START_FAILURE.signIn, 'gemini')).toBe(`${START_ERROR_TEXT.signIn('Gemini CLI')}`);
    expect(of(START_FAILURE.signIn, 'codex')).toBe(
      'Codex is not signed in on the computer that runs this conversation. To fix it, open Settings > AI accounts in Guildwise and sign in on that computer, then send your message again.',
    );
    expect(of(START_FAILURE.apiKey)).toBe(START_ERROR_TEXT.apiKey);
    expect(of(START_FAILURE.accountMissing)).toBe(START_ERROR_TEXT.accountMissing);
    expect(of(START_FAILURE.privateSpace, 'some-new-engine')).toContain('keeps some-new-engine apart');
  });

  it('anything else gets the one fixed sentence', () => {
    for (const err of [
      enoent(),
      Object.assign(new Error("EACCES: permission denied, mkdir '/srv/x'"), { code: 'EACCES' }),
      new Error('could not start claude-code: /usr/local/bin/claude is not executable'),
      'a thrown string',
      undefined,
      null,
    ]) {
      const v = startErrorOf(err, { runtime: 'claude-code' });
      expect(v).toEqual({ kind: 'unknown', text: START_ERROR_TEXT.unknown });
      expect(v.text).not.toMatch(LEAK);
    }
  });
});

describe('startFailure', () => {
  it('keeps the message as it is and adds the code', () => {
    const err = startFailure(START_FAILURE.apiKey, 'needs an API key for DevOps on this computer');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('needs an API key for DevOps on this computer');
    expect(startFailureOf(err)).toBe('api_key_missing');
    expect(startFailureOf(enoent())).toBeUndefined();
    expect(startFailureOf(null)).toBeUndefined();
  });
});

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const builder = BUILTIN_ROLES.find((r) => r.key === 'builder');
if (!builder) throw new Error('role');

const chatStart = (message: string) => ({
  chatId: uuidv7(),
  threadId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
  agent: {
    agentId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    name: 'Ada',
    roleKey: 'builder',
    seniority: 'junior',
    runtime: 'mock',
    model: 'mock',
    skills: [],
    permissions: builder.permissions,
    isDevops: false,
  },
  message,
  context: {},
});

/** Starts a harness whose chat adapter throws `startChat` with what `fail` returns. */
async function failingStart(fail: (input: ChatStartInput) => Promise<RuntimeSession>) {
  h = await startHarness();
  const adapter = new FakeChatAdapter();
  adapter.startChat = fail;
  h.runner.chat.deps.adapters.set('mock', adapter);
  const log = (h.runner.chat as unknown as { log: Logger }).log;
  return { h, error: vi.spyOn(log, 'error'), warn: vi.spyOn(log, 'warn') };
}

describe('a chat turn that throws while it starts', () => {
  it('a known error reaches the conversation in plain words', async () => {
    const t = await failingStart(async () => {
      throw startFailure(START_FAILURE.privateSpace, 'the Claude Code sandbox is unavailable: bwrap missing');
    });
    const msg = chatStart('hello');
    t.h.server.send('chat.start', msg);
    const err = await t.h.server.waitFor('chat.error', (e) => e.chatId === msg.chatId);
    expect(err.error).toBe(
      "The private space that keeps Mock apart from the rest of the computer cannot start on the computer that runs this conversation. The Guildwise app's log on that computer says what is missing; once that is fixed, send your message again.",
    );
    expect(
      t.warn.mock.calls.some(([m]) =>
        String(m).includes('the Claude Code sandbox is unavailable: bwrap missing'),
      ),
    ).toBe(true);
  });

  it('an unknown system error shows the fixed sentence, and its original message goes to the log', async () => {
    const thrown = enoent();
    const t = await failingStart(async () => {
      throw thrown;
    });
    const msg = chatStart('hello');
    t.h.server.send('chat.start', msg);
    const err = await t.h.server.waitFor('chat.error', (e) => e.chatId === msg.chatId);
    expect(err.error).toBe(START_ERROR_TEXT.unknown);
    expect(err.error).not.toMatch(LEAK);
    const logged = t.error.mock.calls.filter(([m]) => String(m).includes(thrown.message));
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[1]).toBe(thrown);
  });

  it('a turn cancelled while it starts shows "cancelled", not the fixed sentence', async () => {
    let fail: (e: Error) => void = () => {};
    let started: () => void = () => {};
    const inStart = new Promise<void>((r) => {
      started = r;
    });
    const t = await failingStart(
      () =>
        new Promise<RuntimeSession>((_, reject) => {
          fail = reject;
          started();
        }),
    );
    const msg = chatStart('hello');
    t.h.server.send('chat.start', msg);
    await inStart;
    t.h.server.send('chat.cancel', { chatId: msg.chatId });
    await vi.waitFor(() => expect(t.h.runner.chat.size).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    fail(new Error('spawn interrupted'));
    const err = await t.h.server.waitFor('chat.error', (e) => e.chatId === msg.chatId);
    expect(err.error).toBe('cancelled');
    expect(err.error).not.toBe(START_ERROR_TEXT.unknown);
  });
});
