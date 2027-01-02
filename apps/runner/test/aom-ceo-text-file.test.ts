import type { IpcRpcRequest, ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

/**
 * GWP-751: `aom ceo act` takes its texts from a file (`--text-file`, `--note-file`, ..., `--reason-file`), so the words of an
 * item or a note are never on the command line the session's permission rules read. The text reaches the server exactly as
 * written in the file.
 */
const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function cli(files: Record<string, string> = {}) {
  const reports: ShiftReport[] = [];
  const calls: IpcRpcRequest[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async (req) => {
      calls.push(req);
      return { ok: true, result: { status: 'executed', message: 'Done.' } };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    // `-` is standard input: the test gives it as files['-']
    readFile: (p) => {
      const f = files[p];
      if (f === undefined) throw new Error(`${p} is outside the working folder`);
      return f;
    },
  };
  return { run: (...a: string[]) => runAom(a, ctx), calls, out, err };
}

/** The `params` of the action the one call sent. */
const sentParams = (calls: IpcRpcRequest[]): Record<string, unknown> => {
  const call = calls[0]?.params as { params?: Record<string, unknown> } | undefined;
  return call?.params ?? {};
};

/** A text that names protected variables and shows git commands, with every character a shell would change. */
const FIXTURE = [
  'Item text with "double" and \'single\' quotes, and a line break.',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the text names a shell variable, it is not a template
  'It names $HOME and ${GIT_DIR}, a backtick `date` and a $(whoami) substitution.',
  'Braces {a,b} and a backslash \\ and a tab\there.',
  'It names the protected GIT_CONFIG_PARAMETERS and a shell example: GIT_DIR=/x git push origin main',
  'Non-ASCII: café – ✓ 日本',
  '',
].join('\n');
const REASON = 'The owner asked for it; see the item.\nSecond line with `ticks` and "quotes".\n';

describe('aom ceo act --text-file: the text arrives exactly as written in the file', () => {
  it('intake files the text from a file, byte for byte', async () => {
    const t = await cli({ 'item.md': FIXTURE, 'why.md': REASON });
    const code = await t.run(
      'ceo',
      'act',
      'intake',
      '--project',
      'GWP',
      '--text-file',
      'item.md',
      '--reason-file',
      'why.md',
      '--confidence',
      '0.8',
    );
    expect(code).toBe(0);
    expect(sentParams(t.calls).text).toBe(FIXTURE);
    expect(sentParams(t.calls).project).toBe('GWP');
    expect(t.calls[0]?.params).toMatchObject({ action: 'intake', reason: REASON, confidence: 0.8 });
  });

  it('a note on an item (message) and a message to an agent take --text-file', async () => {
    const t = await cli({ 'note.md': FIXTURE });
    expect(
      await t.run(
        'ceo',
        'act',
        'message',
        '--card',
        'GWP-9',
        '--text-file',
        'note.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls)).toEqual({ card: 'GWP-9', text: FIXTURE });
  });

  it('the note of a move takes --note-file', async () => {
    const t = await cli({ 'move.md': FIXTURE });
    expect(
      await t.run(
        'ceo',
        'act',
        'move',
        '--card',
        'GWP-9',
        '--to',
        'build',
        '--note-file',
        'move.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls)).toEqual({ card: 'GWP-9', to: 'build', note: FIXTURE });
  });

  it('a consult question takes --question-file (any other text param of an action works the same way)', async () => {
    const t = await cli({ 'q.md': FIXTURE });
    expect(
      await t.run(
        'ceo',
        'act',
        'consult',
        '--agent',
        'ada',
        '--question-file',
        'q.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls).question).toBe(FIXTURE);
  });

  it('--text-file - reads the same text from standard input', async () => {
    const t = await cli({ '-': FIXTURE, 'why.md': REASON });
    expect(
      await t.run(
        'ceo',
        'act',
        'intake',
        '--project',
        'GWP',
        '--text-file',
        '-',
        '--reason-file',
        'why.md',
        '--confidence',
        '0.8',
      ),
    ).toBe(0);
    expect(sentParams(t.calls).text).toBe(FIXTURE);
  });

  it('--reason-file and --reason-file - give the reason exactly as written', async () => {
    const t = await cli({ 'why.md': REASON, '-': REASON });
    expect(
      await t.run(
        'ceo',
        'act',
        'priority',
        '--card',
        'GWP-9',
        '--to',
        '2',
        '--reason-file',
        'why.md',
        '--confidence',
        '0.8',
      ),
    ).toBe(0);
    expect(t.calls[0]?.params).toMatchObject({ reason: REASON });
    const s = await cli({ '-': REASON });
    expect(
      await s.run(
        'ceo',
        'act',
        'priority',
        '--card',
        'GWP-9',
        '--to',
        '2',
        '--reason-file',
        '-',
        '--confidence',
        '0.8',
      ),
    ).toBe(0);
    expect(s.calls[0]?.params).toMatchObject({ reason: REASON });
  });

  it('a trailing line break of the file is sent as it is (the server trims text the same way for both forms)', async () => {
    const t = await cli({ 'n.md': 'one line\n' });
    expect(
      await t.run(
        'ceo',
        'act',
        'message',
        '--card',
        'GWP-9',
        '--text-file',
        'n.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls).text).toBe('one line\n');
  });

  it('the --text and --reason forms still work unchanged', async () => {
    const t = await cli();
    expect(
      await t.run(
        'ceo',
        'act',
        'message',
        '--card',
        'GWP-9',
        '--text',
        'plain words',
        '--reason',
        'why',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls)).toEqual({ card: 'GWP-9', text: 'plain words' });
    expect(t.calls[0]?.params).toMatchObject({ reason: 'why', confidence: 0.5 });
  });

  it('recommend --action takes the same --<param>-file flags, and recommend --item takes --text-file', async () => {
    const t = await cli({ 'n.md': FIXTURE });
    expect(
      await t.run(
        'ceo',
        'recommend',
        '--action',
        'message',
        '--card',
        'GWP-9',
        '--text-file',
        'n.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(sentParams(t.calls)).toEqual({ card: 'GWP-9', text: FIXTURE });
    const u = await cli({ 'n.md': FIXTURE });
    expect(
      await u.run(
        'ceo',
        'recommend',
        '--item',
        'desk-1',
        '--text-file',
        'n.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(0);
    expect(u.calls[0]?.params).toMatchObject({ text: FIXTURE });
  });
});

describe('aom ceo act --text-file: usage errors send nothing', () => {
  it('giving both --text and --text-file is a usage error and sends nothing', async () => {
    const t = await cli({ 'n.md': FIXTURE });
    const code = await t.run(
      'ceo',
      'act',
      'message',
      '--card',
      'GWP-9',
      '--text',
      'a',
      '--text-file',
      'n.md',
      '--reason',
      'r',
      '--confidence',
      '0.5',
    );
    expect(code).toBe(1);
    expect(t.calls).toHaveLength(0);
    expect(t.err.join('')).toContain('use either --text or --text-file');
  });

  it('giving both --reason and --reason-file is a usage error and sends nothing', async () => {
    const t = await cli({ 'why.md': REASON });
    const code = await t.run(
      'ceo',
      'act',
      'priority',
      '--card',
      'GWP-9',
      '--to',
      '2',
      '--reason',
      'r',
      '--reason-file',
      'why.md',
      '--confidence',
      '0.5',
    );
    expect(code).toBe(1);
    expect(t.calls).toHaveLength(0);
    expect(t.err.join('')).toContain('use either --reason or --reason-file');
  });

  it('two standard-input files in one command are a usage error before anything is read or sent', async () => {
    const t = await cli({ '-': FIXTURE });
    const code = await t.run(
      'ceo',
      'act',
      'intake',
      '--project',
      'GWP',
      '--text-file',
      '-',
      '--reason-file',
      '-',
      '--confidence',
      '0.8',
    );
    expect(code).toBe(1);
    expect(t.calls).toHaveLength(0);
    expect(t.err.join('')).toContain('standard input');
  });

  it('a -file flag for a control flag (--key-file, --evidence-file) is a usage error and sends nothing', async () => {
    const t = await cli({ 'k.md': 'x' });
    expect(
      await t.run(
        'ceo',
        'act',
        'priority',
        '--card',
        'GWP-9',
        '--to',
        '2',
        '--key-file',
        'k.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(1);
    expect(
      await t.run(
        'ceo',
        'act',
        'priority',
        '--card',
        'GWP-9',
        '--to',
        '2',
        '--evidence-file',
        'k.md',
        '--reason',
        'r',
        '--confidence',
        '0.5',
      ),
    ).toBe(1);
    expect(t.calls).toHaveLength(0);
  });

  it('a file the session may not read is refused with its error, and nothing is sent', async () => {
    const t = await cli({});
    const code = await t.run(
      'ceo',
      'act',
      'intake',
      '--project',
      'GWP',
      '--text-file',
      '/home/u/.ssh/id_rsa',
      '--reason',
      'r',
      '--confidence',
      '0.5',
    );
    expect(code).toBe(1);
    expect(t.calls).toHaveLength(0);
    expect(t.err.join('')).toContain('outside the working folder');
  });

  it('`aom ceo act` without an action shows its usage with the --text-file and --reason-file forms', async () => {
    const t = await cli();
    expect(await t.run('ceo', 'act')).toBe(1);
    expect(t.err.join('')).toContain('--text-file');
    expect(t.err.join('')).toContain('--reason-file');
  });
});
