import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { OwnerTurnInput, RuntimeEvent, RuntimeSession } from '../src/adapters/types.ts';
import { copySessionTranscript, transcriptFile } from '../src/sessions/registry.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { CEO_AGENT, ceoChatStart, FakeChatAdapter, THREAD } from './owner-helpers.ts';

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  cleanupTmp();
});

const OTHER_THREAD = '019e3f6a-7b1c-7a2d-8c3e-0123456789c9';
const HISTORY = '## The conversation so far\n\n### Owner\nThe code word is HERON.';

/**
 * A fake Claude: it checks for a session the way the Claude adapter does (the transcript file in the config dir, keyed by the
 * working folder) and, like Claude, writes the transcript of the session it ran there. `failResume` makes a resumed session
 * fail before it says anything (exit 1), like Claude on an unknown session id.
 */
class TranscriptAdapter extends FakeChatAdapter {
  failResume?: { code: number | null; authFailed?: boolean };
  sessionIds: string[] = [];
  hasSession(input: { sandbox: { configDir: string }; cwd: string; sessionId: string }): boolean {
    return copySessionTranscript(input.sandbox.configDir, input.sessionId, input.cwd) !== 'missing';
  }
  override async startOwnerTurn(input: OwnerTurnInput): Promise<RuntimeSession> {
    this.ownerTurns.push(input);
    const keep = input.conversationDir ?? input.turnDir;
    const sid = input.resumeSessionId ?? `sess-${this.ownerTurns.length}`;
    this.sessionIds.push(sid);
    const fail = input.resumeSessionId ? this.failResume : undefined;
    if (!fail) {
      const f = transcriptFile(join(keep, 'config'), join(keep, 'work'), sid);
      mkdirSync(join(f, '..'), { recursive: true });
      writeFileSync(f, `{"turn":"${input.chatId}"}\n`, { flag: 'a' });
      // Claude writes with its own (umask) modes, not private ones
      chmodSync(join(f, '..'), 0o755);
      chmodSync(f, 0o644);
    }
    const cacheReadTokens = input.resumeSessionId ? 900 : 0;
    async function* gen(): AsyncGenerator<RuntimeEvent> {
      yield { kind: 'session', runtimeSessionId: sid };
      if (fail) {
        yield {
          kind: 'exit',
          code: fail.code,
          error: `No conversation found with session ID: ${sid}`,
          ...(fail.authFailed ? { authFailed: true } : {}),
        };
        return;
      }
      yield { kind: 'delta', text: 'owner reply' };
      yield { kind: 'final', text: 'owner reply' };
      yield { kind: 'exit', code: 0 };
    }
    // a resumed session reads its earlier prefix from the prompt cache
    const usage = () => ({ inputTokens: 1, outputTokens: 2, cacheReadTokens, cacheWriteTokens: 0 });
    return { events: () => gen(), stop: async () => {}, usage };
  }
}

interface Logs {
  info: string[];
  warn: string[];
}

async function runner(fullPower = true) {
  h = await startHarness();
  const adapter = new TranscriptAdapter();
  h.runner.chat.deps.adapters.set('mock', adapter);
  setFullPower(fullPower);
  const logs: Logs = { info: [], warn: [] };
  (h.runner.chat as unknown as { log: unknown }).log = {
    info: (m: string) => logs.info.push(m),
    warn: (m: string) => logs.warn.push(m),
    error: () => {},
  };
  return { adapter, logs };
}

function setFullPower(on: boolean) {
  (h!.runner as unknown as { opts: { config: { ceo: { fullPower: boolean } } } }).opts.config.ceo = {
    fullPower: on,
  };
}

const convDir = (threadId = THREAD, agentId = CEO_AGENT) =>
  join(h!.dataDir, 'ceo-conversations', agentId, threadId);

async function turn(text: string, over: Record<string, unknown> = {}) {
  const msg = ceoChatStart(text, { ceoMode: 'owner', history: HISTORY, ...over });
  h!.server.send('chat.start', msg);
  const done = await h!.server.waitFor('chat.done', (d) => d.chatId === msg.chatId);
  return { msg, done };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

function dirsUnder(dir: string): string[] {
  const out = [dir];
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) out.push(...dirsUnder(join(dir, e.name)));
  return out;
}

/** Every folder of the kept dir is 0700 and every file 0600 (POSIX). */
function expectPrivate(dir: string) {
  if (process.platform === 'win32') return;
  for (const d of dirsUnder(dir)) expect({ d, mode: statSync(d).mode & 0o777 }).toEqual({ d, mode: 0o700 });
  const files = filesUnder(dir);
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) expect({ f, mode: statSync(f).mode & 0o777 }).toEqual({ f, mode: 0o600 });
}

describe('a full-power owner conversation resumes its session', () => {
  it('turn 2 resumes turn 1 session in the same kept conversation dir', async () => {
    const { adapter, logs } = await runner();
    const one = await turn('remember the code word HERON');
    const t1 = adapter.ownerTurns[0]!;
    expect(t1.resumeSessionId).toBeUndefined();
    expect(t1.conversationDir).toBe(convDir());
    expect(one.done.runtimeSessionId).toBe('sess-1');
    // kept after the turn; the per-turn dir (secrets) is gone
    expect(existsSync(convDir())).toBe(true);
    expect(existsSync(join(h!.dataDir, 'ceo-turns', one.msg.chatId))).toBe(false);
    expect(statSync(convDir()).mode & 0o777).toBe(0o700);
    expectPrivate(convDir());

    const two = await turn('what was the code word?', { resumeSessionId: 'sess-1' });
    expectPrivate(convDir());
    const t2 = adapter.ownerTurns[1]!;
    expect(t2.resumeSessionId).toBe('sess-1');
    expect(t2.conversationDir).toBe(convDir());
    expect(t2.message).not.toContain('<conversation-history>');
    expect(two.done.runtimeSessionId).toBe('sess-1');
    expect(two.done.resumed).toBeUndefined();
    expect(logs.info.some((m) => m.includes('resumes session sess-1'))).toBe(true);
  });

  it('the resumed turn reports the cache reads of its session; a fresh first turn has none', async () => {
    await runner();
    const one = await turn('remember the code word HERON');
    const two = await turn('what was the code word?', { resumeSessionId: 'sess-1' });
    expect(one.done.usage?.cacheReadTokens ?? 0).toBe(0);
    expect(two.done.usage?.cacheReadTokens).toBe(900);
  });

  it('restricted to full power: the restricted session is never restored into the kept dir', async () => {
    const { adapter } = await runner(false);
    const one = await turn('restricted turn');
    expect(one.done.degraded).toBe('full_power_off');
    expect(adapter.ownerTurns).toHaveLength(0);
    const r = adapter.chats[0]!;
    // the restricted session's transcript in its own sandbox (a distinct id and a marker)
    const marker = 'RESTRICTED-MARKER-7731';
    const rf = transcriptFile(r.sandbox.configDir, r.cwd, 'r-1');
    mkdirSync(join(rf, '..'), { recursive: true });
    writeFileSync(rf, `{"text":"${marker}"}\n`);

    setFullPower(true);
    const two = await turn('full power turn', { resumeSessionId: 'r-1' });
    const t = adapter.ownerTurns[0]!;
    expect(t.resumeSessionId).toBeUndefined();
    expect(t.message).toContain('<conversation-history>');
    expect(two.done.resumed).toBe(false);
    const kept = filesUnder(convDir());
    expect(kept.map((f) => f.split('/').pop())).not.toContain('r-1.jsonl');
    for (const f of kept) expect(readFileSync(f, 'utf8')).not.toContain(marker);
  });

  it('a CEO turn on a direct-model runtime with full power off removes the kept dir too', async () => {
    await runner();
    await turn('first');
    expect(existsSync(convDir())).toBe(true);
    setFullPower(false);
    const direct = Object.assign(new FakeChatAdapter(), { instructionStyle: 'tools' as const });
    h!.runner.chat.deps.adapters.set('mock', direct);
    await turn('second', { resumeSessionId: 'sess-1' });
    expect(direct.chats).toHaveLength(1);
    expect(direct.ownerTurns).toHaveLength(0);
    expect(existsSync(convDir())).toBe(false);
  });

  it('two conversations never share a dir or resume each other', async () => {
    const { adapter } = await runner();
    await turn('in A');
    // B asks for A's session id: it is not in B's dir, so B starts fresh with its history
    const b = await turn('in B', { threadId: OTHER_THREAD, resumeSessionId: 'sess-1' });
    const tb = adapter.ownerTurns[1]!;
    expect(tb.conversationDir).toBe(convDir(OTHER_THREAD));
    expect(tb.conversationDir).not.toBe(adapter.ownerTurns[0]!.conversationDir);
    expect(tb.resumeSessionId).toBeUndefined();
    expect(tb.message).toContain('<conversation-history>');
    expect(b.done.resumed).toBe(false);
  });

  it('a new chat (first turn of another thread) removes the earlier conversation dir; a cancel does not', async () => {
    const { adapter } = await runner();
    await turn('first');
    expect(existsSync(convDir())).toBe(true);
    // a cancelled turn of the same conversation keeps the dir
    const msg = ceoChatStart('stopped', { ceoMode: 'owner', resumeSessionId: 'sess-1' });
    h!.server.send('chat.start', msg);
    h!.server.send('chat.cancel', { chatId: msg.chatId });
    await new Promise((r) => setTimeout(r, 300));
    expect(adapter.ownerTurns).toHaveLength(2);
    expect(existsSync(convDir())).toBe(true);
    await turn('new chat', { threadId: OTHER_THREAD });
    expect(existsSync(convDir())).toBe(false);
    expect(existsSync(convDir(OTHER_THREAD))).toBe(true);
  });

  it('full power revoked between turns: the next turn runs restricted and the kept dir is removed', async () => {
    const { adapter } = await runner();
    await turn('first');
    setFullPower(false);
    const two = await turn('second', { resumeSessionId: 'sess-1' });
    expect(adapter.ownerTurns).toHaveLength(1);
    expect(adapter.chats).toHaveLength(1);
    expect(two.done.degraded).toBe('full_power_off');
    expect(existsSync(convDir())).toBe(false);
    // the full-power session is not in the restricted sandbox: nothing is resumed or copied there
    const r = adapter.chats[0]!;
    expect(r.resumeSessionId).toBeUndefined();
    expect(r.message).toContain('<conversation-history>');
    const names = existsSync(r.sandbox.configDir)
      ? filesUnder(r.sandbox.configDir).map((f) => f.split('/').pop())
      : [];
    expect(names).not.toContain('sess-1.jsonl');
  });

  it('every turn gets a new credential; the earlier one is revoked and never lands in the kept dir', async () => {
    const { adapter } = await runner();
    await turn('first');
    await turn('second', { resumeSessionId: 'sess-1' });
    const [t1, t2] = adapter.ownerTurns;
    const tok1 = t1!.env.AOM_SHIFT_TOKEN!;
    expect(tok1).toBeTruthy();
    expect(t2!.env.AOM_SHIFT_TOKEN).not.toBe(tok1);
    expect(t2!.env.AOM_SHIFT_ENV_FILE).not.toBe(t1!.env.AOM_SHIFT_ENV_FILE);
    const shifts = (h!.runner.chat.deps.ipc as unknown as { shifts: Map<string, unknown> }).shifts;
    expect(shifts.has(tok1)).toBe(false);
    expect(shifts.has(t2!.env.AOM_SHIFT_TOKEN!)).toBe(false);
    for (const f of filesUnder(convDir())) {
      const text = readFileSync(f, 'utf8');
      expect(text).not.toContain(tok1);
      expect(text).not.toContain(t2!.env.AOM_SHIFT_TOKEN!);
    }
    const names = filesUnder(convDir()).map((f) => f.split('/').pop());
    expect(names).not.toContain('aom-permission.json');
    expect(names).not.toContain('floor.json');
  });

  it('a corrupt conversation dir (a symlink) is replaced and the turn starts fresh with its history', async () => {
    const { adapter, logs } = await runner();
    const elsewhere = join(h!.dataDir, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(convDir(), '..'), { recursive: true });
    symlinkSync(elsewhere, convDir());
    const r = await turn('hello', { resumeSessionId: 'sess-9' });
    expect(statSync(convDir()).isDirectory()).toBe(true);
    expect(adapter.ownerTurns[0]!.resumeSessionId).toBeUndefined();
    expect(adapter.ownerTurns[0]!.message).toContain('<conversation-history>');
    expect(r.done.resumed).toBe(false);
    expect(logs.warn.some((m) => m.includes('not a plain folder'))).toBe(true);
    expect(logs.warn.some((m) => m.includes('not resumed'))).toBe(true);
  });

  it('a resume that fails before any output falls back once to a fresh session with the history', async () => {
    const { adapter, logs } = await runner();
    await turn('first');
    adapter.failResume = { code: 1 };
    const two = await turn('second', { resumeSessionId: 'sess-1' });
    expect(adapter.ownerTurns).toHaveLength(3);
    expect(adapter.ownerTurns[1]!.resumeSessionId).toBe('sess-1');
    const fresh = adapter.ownerTurns[2]!;
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.conversationDir).toBe(convDir());
    expect(fresh.message).toContain('<conversation-history>');
    expect(two.done.runtimeSessionId).toBe('sess-3');
    expect(two.done.resumed).toBe(false);
    expect(logs.warn.some((m) => m.includes('could not be resumed'))).toBe(true);
  });

  it('a login failure on resume is not retried', async () => {
    const { adapter } = await runner();
    await turn('first');
    adapter.failResume = { code: 1, authFailed: true };
    const msg = ceoChatStart('second', { ceoMode: 'owner', resumeSessionId: 'sess-1' });
    h!.server.send('chat.start', msg);
    await h!.server.waitFor('chat.error', (d) => d.chatId === msg.chatId);
    expect(adapter.ownerTurns).toHaveLength(2);
  });

  it('an order turn keeps the per-turn layout and no conversation dir', async () => {
    const { adapter } = await runner();
    const { createHash } = await import('node:crypto');
    const title = 'Auto-fix';
    const body = 'Do it.';
    const m = ceoChatStart('run the order', {
      ceoMode: 'order',
      chatId: uuidv7(),
      order: {
        entryId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
        versionHash: createHash('sha256').update(`${title}\n${body}`).digest('hex'),
        title,
        body,
        ownerMarked: true,
        covers: [],
      },
    });
    h!.server.send('chat.start', m);
    await h!.server.waitFor('chat.done', (x) => x.chatId === m.chatId);
    expect(adapter.ownerTurns[0]!.conversationDir).toBeUndefined();
    expect(existsSync(join(h!.dataDir, 'ceo-turns', m.chatId))).toBe(false);
    expect(existsSync(join(h!.dataDir, 'ceo-conversations'))).toBe(false);
  });

  it('the start sweep removes per-turn leftovers and conversations nobody resumes', async () => {
    await runner();
    await turn('first');
    mkdirSync(join(h!.dataDir, 'ceo-turns', 'left-over'), { recursive: true });
    // a day and more later: idle
    const n = h!.runner.chat.sweepConversations('start', Date.now() + 25 * 3_600_000);
    expect(n).toBe(2);
    expect(existsSync(convDir())).toBe(false);
    expect(existsSync(join(h!.dataDir, 'ceo-turns', 'left-over'))).toBe(false);
  });
});
