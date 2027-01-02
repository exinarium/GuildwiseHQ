import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcRpcResponse } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/aom/aom-cli.ts';
import { ceoFileDocRequest, ceoFileDocument } from '../src/documents/file.ts';
import { removeVaultDocFiles } from '../src/vaults/write.ts';
import { cleanupTmp, gitCommit, sh, tmp } from './helpers.ts';

cleanupTmp();

const STAGED = '3f0c6a4e-1b2d-4c5e-8f90-123456789abc';

function setup(actResult: unknown = { status: 'executed', message: 'Filed' }) {
  const scratch = tmp();
  const attachments = tmp();
  const calls: Array<Record<string, unknown>> = [];
  const ceo = vi.fn(async (p: Record<string, unknown>): Promise<IpcRpcResponse> => {
    calls.push(p);
    if (p.op === 'file_doc_begin') return { ok: true, result: { uploadId: STAGED } } as IpcRpcResponse;
    return { ok: true, result: actResult } as IpcRpcResponse;
  });
  const uploadDocument = vi.fn(async () => ({ staged: STAGED }));
  return { scratch, attachments, calls, ceo, http: { uploadDocument } };
}

const req = (path: string, over: Record<string, unknown> = {}) =>
  ceoFileDocRequest({
    path,
    title: 'Plan',
    tags: ['gw2'],
    card: 'GWP-12',
    reason: 'owner asked',
    confidence: 0.9,
    ...over,
  });

describe('aom ceo act file-doc', () => {
  it('parses --tags as a value for ceo', () => {
    expect(parseArgs(['act', 'file-doc', '--tags', 'a,b'], 'ceo').flags.get('tags')).toEqual(['a,b']);
  });

  it('needs a card or a project', () => {
    expect(() => ceoFileDocRequest({ path: '/a.md', title: 'T', reason: 'r', confidence: 1 })).toThrow(
      /card .* or the project/,
    );
  });

  it('reads a file of her folders, begins, uploads, then runs act file-doc with the staged id', async () => {
    const s = setup();
    writeFileSync(join(s.attachments, 'plan.md'), '# Plan\n');
    const out = await ceoFileDocument({
      req: req(join(s.attachments, 'plan.md')),
      roots: [s.scratch, s.attachments],
      ceo: s.ceo,
      http: s.http,
    });
    expect(s.calls.map((c) => c.op)).toEqual(['file_doc_begin', 'act']);
    expect(s.calls[0]).toMatchObject({
      name: 'plan.md',
      size: 7,
      title: 'Plan',
      tags: ['gw2'],
      card: 'GWP-12',
    });
    expect(s.calls[0]).not.toHaveProperty('bytes');
    expect(s.http.uploadDocument).toHaveBeenCalledWith(STAGED, expect.any(Buffer));
    expect(s.calls[1]).toMatchObject({
      action: 'file-doc',
      params: { staged: STAGED, title: 'Plan', tags: ['gw2'], card: 'GWP-12' },
      reason: 'owner asked',
      confidence: 0.9,
    });
    expect(out).toMatchObject({ status: 'executed' });
  });

  it('refuses a file outside her folders, with nothing sent', async () => {
    const s = setup();
    const outside = tmp();
    writeFileSync(join(outside, 'x.md'), '# X\n');
    await expect(
      ceoFileDocument({ req: req(join(outside, 'x.md')), roots: [s.scratch], ceo: s.ceo, http: s.http }),
    ).rejects.toThrow(/outside your working/);
    expect(s.calls).toEqual([]);
  });

  it('refuses a file holding a secret, with nothing sent', async () => {
    const s = setup();
    writeFileSync(join(s.scratch, 'k.md'), `key: AKIA${'A'.repeat(16)}\n`);
    await expect(
      ceoFileDocument({ req: req(join(s.scratch, 'k.md')), roots: [s.scratch], ceo: s.ceo, http: s.http }),
    ).rejects.toThrow(/nothing was stored/);
    expect(s.calls).toEqual([]);
  });
});

describe('removeVaultDocFiles', () => {
  function vault() {
    const dir = tmp();
    mkdirSync(join(dir, 'projects/gwp/docs'), { recursive: true });
    writeFileSync(join(dir, 'projects/gwp/docs/plan.md'), '# Plan\n');
    writeFileSync(join(dir, 'projects/gwp/docs/boards.html'), '<p>x</p>\n');
    writeFileSync(join(dir, 'projects/gwp/docs/boards.md'), '# Boards\n');
    gitCommit(dir);
    return dir;
  }

  it('removes the file and its stub in one commit; a missing path is already removed', async () => {
    const dir = vault();
    const before = Number(sh(dir, 'git', ['rev-list', '--count', 'HEAD']));
    const r = await removeVaultDocFiles(dir, {
      paths: ['projects/gwp/docs/boards.md', 'projects/gwp/docs/boards.html', 'projects/gwp/docs/gone.md'],
      commitMessage: 'docs: withdraw boards',
    });
    expect(r.removed).toEqual(['projects/gwp/docs/boards.md', 'projects/gwp/docs/boards.html']);
    expect(r.committed).toBe(true);
    expect(existsSync(join(dir, 'projects/gwp/docs/boards.html'))).toBe(false);
    expect(existsSync(join(dir, 'projects/gwp/docs/plan.md'))).toBe(true);
    expect(Number(sh(dir, 'git', ['rev-list', '--count', 'HEAD']))).toBe(before + 1);
    // Again: nothing to remove is success, with no commit.
    const again = await removeVaultDocFiles(dir, {
      paths: ['projects/gwp/docs/boards.md'],
      commitMessage: 'docs: withdraw boards',
    });
    expect(again).toEqual({ removed: [], committed: false });
  });

  it('refuses the whole command when one path is outside a docs folder', async () => {
    const dir = vault();
    await expect(
      removeVaultDocFiles(dir, {
        paths: ['projects/gwp/docs/plan.md', 'projects/gwp/PROJECT.md'],
        commitMessage: 'x',
      }),
    ).rejects.toThrow(/docs folder/);
    expect(existsSync(join(dir, 'projects/gwp/docs/plan.md'))).toBe(true);
  });
});
