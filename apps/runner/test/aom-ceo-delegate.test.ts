import type { IpcRpcRequest } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, delegateRpc, parseArgs, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function cli(
  answer: unknown = { status: 'executed', message: '→ DevOps on devbox: an environment matter.' },
) {
  const calls: IpcRpcRequest[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'Recorded.' }) as never,
    rpc: async (req) => {
      calls.push(req);
      return { ok: true, result: answer };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => {
      throw new Error('no files');
    },
  };
  return { run: (...a: string[]) => runAom(a, ctx), calls, out, err };
}

const base = ['--reason', 'the owner asked for it', '--confidence', '0.8'];
const rpcOf = (...a: string[]) => delegateRpc(parseArgs(['delegate', ...a], 'ceo'));

describe('aom ceo delegate', () => {
  it('a new request with a DevOps route: the route flags become the devops params, the line is printed', async () => {
    const t = await cli();
    const code = await t.run(
      'ceo',
      'delegate',
      '--title',
      'Test site is slow',
      '--request',
      'the test site is slow, sort it out',
      '--route',
      'devops',
      '--env',
      'test',
      '--text',
      'Find the cause and fix it.',
      '--why',
      'the test site is an environment matter',
      ...base,
    );
    expect(code).toBe(0);
    expect(t.calls[0]!.method).toBe('ceo');
    expect(t.calls[0]!.params).toMatchObject({
      op: 'delegate',
      title: 'Test site is slow',
      request: 'the test site is slow, sort it out',
      route: 'devops',
      why: 'the test site is an environment matter',
      params: { env: 'test', text: 'Find the cause and fix it.' },
      reason: 'the owner asked for it',
      confidence: 0.8,
      dryRun: false,
    });
    expect(t.out.join('\n')).toMatch(/→ DevOps on devbox/);
  });

  it('a refusal exits 1', async () => {
    const t = await cli({ status: 'refused', message: 'no re-routes left' });
    const code = await t.run(
      'ceo',
      'delegate',
      '--task',
      't1',
      '--route',
      'self',
      '--why',
      'mine',
      '--result',
      'x',
      ...base,
    );
    expect(code).toBe(1);
  });

  it('needs --route, --why and a task or a title', async () => {
    const t = await cli();
    expect(await t.run('ceo', 'delegate', '--title', 'x', '--route', 'self', ...base)).not.toBe(0);
    expect(await t.run('ceo', 'delegate', '--route', 'self', '--why', 'mine', ...base)).not.toBe(0);
    expect(t.calls).toHaveLength(0);
  });

  it('consult: one --agent becomes a list; repair wraps the action; owner names the matter', () => {
    expect(
      rpcOf(
        '--task',
        't1',
        '--route',
        'consult',
        '--agent',
        'Mary',
        '--question',
        'What would it affect?',
        '--why',
        'an architect knows',
        ...base,
      ),
    ).toMatchObject({
      task: 't1',
      route: 'consult',
      params: { agent: ['Mary'], question: 'What would it affect?' },
    });
    expect(
      rpcOf(
        '--task',
        't1',
        '--route',
        'repair',
        '--action',
        'release',
        '--card',
        'TOY-3',
        '--why',
        'the claim is stale',
        ...base,
      ),
    ).toMatchObject({ route: 'repair', params: { action: 'release', params: { card: 'TOY-3' } } });
    expect(
      rpcOf(
        '--task',
        't1',
        '--route',
        'owner',
        '--matter',
        'budget',
        '--question',
        'A bigger server?',
        '--why',
        'costs money',
        ...base,
      ),
    ).toMatchObject({ route: 'owner', params: { matter: { kind: 'budget' }, question: 'A bigger server?' } });
    expect(rpcOf('--task', 't1', '--route', 'self', '--why', 'mine', '--dry-run', ...base)).toMatchObject({
      dryRun: true,
    });
  });
});
