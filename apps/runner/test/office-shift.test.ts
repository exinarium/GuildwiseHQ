import { join } from 'node:path';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { DirectModelAdapter } from '../src/adapters/direct-model.ts';
import type { RuntimeEvent, RuntimeSession, ShiftStartInput } from '../src/adapters/types.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { IpcServer } from '../src/ipc/server.ts';
import type { RunnerKeys } from '../src/secrets/keys.ts';
import { unregisterSecret } from '../src/secrets/redact.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const fakeKeys = {
  publicKey: { keyId: 'key-1' },
  decrypt: (c: string) => Buffer.from(c.slice('sealed:'.length), 'base64').toString('utf8'),
} as unknown as RunnerKeys;
const S = (plain: string): string => `sealed:${Buffer.from(plain).toString('base64')}`;
const u = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const textStep = (text: string): never =>
  ({
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: text },
      { type: 'text-end', id: 't' },
      { type: 'finish', usage: u, finishReason: { unified: 'stop', raw: undefined } },
    ] as never),
  }) as never;
const toolStep = (name: string, input: unknown): never =>
  ({
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'tool-call', toolCallId: `call-${name}`, toolName: name, input: JSON.stringify(input) },
      { type: 'finish', usage: u, finishReason: { unified: 'tool-calls', raw: undefined } },
    ] as never),
  }) as never;

const stoppers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stoppers.splice(0).map((f) => f()));
  unregisterSecret('sk-office-key-123456');
});

async function rig(model: MockLanguageModelV4) {
  const root = tmp('aom-office-shift-');
  const store = new ProviderStore({ file: join(root, 'secrets', 'providers.json'), keys: fakeKeys });
  store.set({ provider: 'openai', keyId: 'key-1', ciphertext: S('sk-office-key-123456'), models: [] });
  const reports: unknown[] = [];
  const ipc = new IpcServer();
  await ipc.start();
  stoppers.push(() => ipc.stop());
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async () => ({ ok: true, result: { text: 'the card' } }),
  });
  const adapter = new DirectModelAdapter({ store, root, modelFactory: () => model });
  const input = (over: Partial<ShiftStartInput> = {}): ShiftStartInput =>
    ({
      shiftId: 's1',
      prompt: 'Write the launch note.',
      instructionsMarkdown: '# Who you are\nA writer.',
      cwd: root,
      sandbox: { home: root, configDir: root, scratch: root, tmp: root, cacheRoot: root },
      agent: {
        agentId: '00000000-0000-4000-8000-0000000000b1',
        name: 'Pat',
        roleKey: 'personal-assistant',
        seniority: 'senior',
        runtime: 'direct-model',
        model: 'openai:gpt-5-mini',
        skills: [],
        permissions: {} as never,
        isDevops: false,
      },
      env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
      addDirs: [],
      maxShiftMinutes: 30,
      kind: 'card',
      ...over,
    }) as ShiftStartInput;
  return { adapter, reports, input };
}

async function collect(s: RuntimeSession): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const e of s.events()) out.push(e);
  return out;
}
const exitOf = (evs: RuntimeEvent[]) =>
  evs.find((e) => e.kind === 'exit') as Extract<RuntimeEvent, { kind: 'exit' }>;

describe('office shift on the model-only runtime', () => {
  it('works the card with typed tools only and reports through the report tool', async () => {
    const model = new MockLanguageModelV4({
      doStream: [toolStep('report', { outcomeId: 'handoff', note: 'Here is the note.' }), textStep('Done.')],
    });
    const r = await rig(model);
    const evs = await collect(await r.adapter.start(r.input()));
    expect(exitOf(evs)).toMatchObject({ code: 0 });
    expect(r.reports).toHaveLength(1);
    expect(JSON.stringify(r.reports[0])).toContain('"outcomeId":"handoff"');
    const names = ((model.doStreamCalls[0]?.tools ?? []) as Array<{ name: string }>)
      .map((t) => t.name)
      .sort();
    expect(names).toEqual([
      'card_show',
      'comment',
      'ledger_search',
      'question',
      'report',
      'skill_list',
      'skill_show',
    ]);
    // no file, shell, git or repository tool by construction
    expect(names.some((n) => /shell|bash|edit|write|read_file|git|repo(?!rt)|exec/.test(n))).toBe(false);
  });

  it('asks a non-blocking question and keeps working', async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolStep('question', {
          text: 'Which tone?',
          options: ['formal', 'casual'],
          recommend: 0,
          why: 'The client  writes\nformally.',
        }),
        toolStep('report', { outcomeId: 'handoff', note: 'Done in a formal tone.' }),
        textStep('Done.'),
      ],
    });
    const r = await rig(model);
    const evs = await collect(await r.adapter.start(r.input()));
    expect(exitOf(evs)).toMatchObject({ code: 0 });
    expect(r.reports).toHaveLength(2);
    // the recommended option and its one-line reason reach the report, so the server accepts the question
    expect(r.reports[0]).toMatchObject({
      report: {
        kind: 'question',
        text: 'Which tone?',
        options: ['formal', 'casual'],
        recommend: 0,
        recommendWhy: 'The client writes formally.',
        blocking: false,
      },
    });
    expect(r.reports[1]).toMatchObject({ report: { kind: 'outcome', outcomeId: 'handoff' } });
  });

  it('a question without two options and a recommendation is not sent', async () => {
    const model = new MockLanguageModelV4({
      doStream: [
        toolStep('question', { text: 'Which tone?', options: ['formal'] }),
        toolStep('report', { outcomeId: 'handoff', note: 'Done.' }),
        textStep('Done.'),
      ],
    });
    const r = await rig(model);
    await collect(await r.adapter.start(r.input()));
    expect(r.reports.some((x) => JSON.stringify(x).includes('"kind":"question"'))).toBe(false);
  });

  it('the question tool tells the model it needs two options, recommend and why', async () => {
    const model = new MockLanguageModelV4({
      doStream: [toolStep('report', { outcomeId: 'handoff', note: 'n' }), textStep('Done.')],
    });
    const r = await rig(model);
    await collect(await r.adapter.start(r.input()));
    const q = ((model.doStreamCalls[0]?.tools ?? []) as Array<{ name: string; description?: string }>).find(
      (t) => t.name === 'question',
    );
    expect(q?.description).toMatch(/two options/);
    expect(q?.description).toMatch(/recommend/);
    expect(q?.description).toMatch(/why/);
  });

  it('exits 1 when the model ends without reporting, so the card is never left stuck', async () => {
    const r = await rig(new MockLanguageModelV4({ doStream: [textStep('I think I am done.')] }));
    const evs = await collect(await r.adapter.start(r.input()));
    expect(exitOf(evs)).toMatchObject({ code: 1, error: 'the agent ended without reporting' });
    expect(r.reports).toHaveLength(0);
  });

  it('refuses DevOps shifts and shifts without the runner IPC', async () => {
    const r = await rig(new MockLanguageModelV4({ doStream: [textStep('x')] }));
    await expect(r.adapter.start(r.input({ kind: 'devops' }))).rejects.toThrow(/cannot work cards/);
    await expect(r.adapter.start(r.input({ env: {} }))).rejects.toThrow(/cannot work cards/);
  });
});
