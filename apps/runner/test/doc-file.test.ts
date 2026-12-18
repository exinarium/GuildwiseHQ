import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcRpcResponse } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { docFileRequest, fileDocumentFromAgent } from '../src/documents/file.ts';
import { readVaultDocFile } from '../src/vaults/write.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function setup() {
  const work = tmp();
  const outside = tmp();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const rpc = vi.fn(async (method: string, params: Record<string, unknown>): Promise<IpcRpcResponse> => {
    calls.push({ method, params });
    return { ok: true, result: { uploadId: 'u1' } } as IpcRpcResponse;
  });
  const uploadDocument = vi.fn(async () => ({
    id: 'doc-1',
    title: 'Design',
    state: 'awaiting',
    url: 'https://app/documents/doc-1',
    cardRef: 'GWP-1',
  }));
  return { work, outside, rpc, calls, http: { uploadDocument } };
}

describe('aom doc file arguments', () => {
  it('needs a file and a title', () => {
    expect(() => docFileRequest({ title: 'x' })).toThrow(/usage/);
    expect(() => docFileRequest({ path: '/a.md' })).toThrow(/usage/);
    expect(docFileRequest({ path: '/a.md', title: ' T ', tags: ['gw2'], card: 'GWP-2' })).toEqual({
      path: '/a.md',
      title: 'T',
      tags: ['gw2'],
      card: 'GWP-2',
    });
  });
});

describe('fileDocumentFromAgent', () => {
  it('files a Markdown file: begin then upload, prints id, state and link', async () => {
    const s = setup();
    writeFileSync(join(s.work, 'design.md'), '# Design\n');
    const out = await fileDocumentFromAgent({
      req: { path: join(s.work, 'design.md'), title: 'Design', tags: ['gw2'] },
      workDir: s.work,
      rpc: s.rpc,
      http: s.http,
    });
    expect(s.calls[0]?.method).toBe('doc.file.begin');
    expect(s.calls[0]?.params).toMatchObject({ name: 'design.md', title: 'Design', tags: ['gw2'], size: 9 });
    expect(s.calls[0]?.params).not.toHaveProperty('card');
    expect(s.http.uploadDocument).toHaveBeenCalledWith('u1', expect.any(Buffer));
    expect(out).toContain('doc-1');
    expect(out).toContain('awaiting approval');
    expect(out).toContain('https://app/documents/doc-1');
  });

  it('files an HTML file with its bytes unchanged and passes --card on', async () => {
    const s = setup();
    const bytes = Buffer.from('<!doctype html><html><body>é</body></html>', 'utf8');
    writeFileSync(join(s.work, 'boards.html'), bytes);
    await fileDocumentFromAgent({
      req: { path: 'boards.html', title: 'Boards', tags: [], card: 'GWP-2' },
      workDir: s.work,
      rpc: s.rpc,
      http: s.http,
    });
    expect(s.calls[0]?.params.card).toBe('GWP-2');
    const sent = s.http.uploadDocument.mock.calls[0] as unknown as [string, Buffer];
    expect(Buffer.compare(sent[1], bytes)).toBe(0);
  });

  it('refuses a path outside the working directory, also through ../ and a symlink', async () => {
    const s = setup();
    writeFileSync(join(s.outside, 'x.md'), 'x');
    for (const path of [join(s.outside, 'x.md'), '../x.md']) {
      await expect(
        fileDocumentFromAgent({
          req: { path, title: 'T', tags: [] },
          workDir: s.work,
          rpc: s.rpc,
          http: s.http,
        }),
      ).rejects.toThrow(/outside your working directory/);
    }
    mkdirSync(join(s.work, 'sub'));
    symlinkSync(join(s.outside, 'x.md'), join(s.work, 'sub', 'link.md'));
    await expect(
      fileDocumentFromAgent({
        req: { path: 'sub/link.md', title: 'T', tags: [] },
        workDir: s.work,
        rpc: s.rpc,
        http: s.http,
      }),
    ).rejects.toThrow(/outside your working directory/);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('refuses a type uploads do not allow, with nothing sent', async () => {
    const s = setup();
    writeFileSync(join(s.work, 'run.sh'), '#!/bin/sh\necho hi\n');
    await expect(
      fileDocumentFromAgent({
        req: { path: 'run.sh', title: 'T', tags: [] },
        workDir: s.work,
        rpc: s.rpc,
        http: s.http,
      }),
    ).rejects.toThrow(/nothing was stored/);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('refuses a file over the size limit', async () => {
    const s = setup();
    writeFileSync(join(s.work, 'big.txt'), Buffer.alloc(20 * 1024 * 1024 + 1, 0x61));
    await expect(
      fileDocumentFromAgent({
        req: { path: 'big.txt', title: 'T', tags: [] },
        workDir: s.work,
        rpc: s.rpc,
        http: s.http,
      }),
    ).rejects.toThrow(/larger than 20 MB/);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('refuses a file holding a secret, naming the label, with nothing sent', async () => {
    const s = setup();
    writeFileSync(join(s.work, 'leak.md'), `token: ghp_${'a'.repeat(36)}\n`);
    await expect(
      fileDocumentFromAgent({
        req: { path: 'leak.md', title: 'T', tags: [] },
        workDir: s.work,
        rpc: s.rpc,
        http: s.http,
      }),
    ).rejects.toThrow(/seems to contain .*nothing was stored/);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('reports the server refusal (for example a card of another project)', async () => {
    const s = setup();
    writeFileSync(join(s.work, 'a.md'), '# A\n');
    const rpc = vi.fn(
      async (): Promise<IpcRpcResponse> =>
        ({ ok: false, error: 'OTHER-1 is in another project' }) as IpcRpcResponse,
    );
    await expect(
      fileDocumentFromAgent({
        req: { path: 'a.md', title: 'T', tags: [], card: 'OTHER-1' },
        workDir: s.work,
        rpc,
        http: s.http,
      }),
    ).rejects.toThrow(/another project/);
    expect(s.http.uploadDocument).not.toHaveBeenCalled();
  });
});

describe('readVaultDocFile', () => {
  it('reads a docs file and refuses everything else', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'projects/gwp/docs'), { recursive: true });
    mkdirSync(join(dir, 'projects/gwp/delivery/docs'), { recursive: true });
    const html = Buffer.from('<html>ÿ</html>', 'latin1');
    writeFileSync(join(dir, 'projects/gwp/docs/GW2-boards.html'), html);
    writeFileSync(join(dir, 'projects/gwp/notes.md'), 'x');
    writeFileSync(join(dir, 'projects/gwp/delivery/docs/r.md'), 'x');
    writeFileSync(join(dir, 'projects/gwp/docs/run.sh'), 'x');
    symlinkSync('/etc/hostname', join(dir, 'projects/gwp/docs/link.md'));
    expect(Buffer.compare(await readVaultDocFile(dir, 'projects/gwp/docs/GW2-boards.html', 1000), html)).toBe(
      0,
    );
    await expect(readVaultDocFile(dir, 'projects/gwp/docs/GW2-boards.html', 5)).rejects.toThrow(/larger/);
    await expect(readVaultDocFile(dir, 'projects/gwp/notes.md', 1000)).rejects.toThrow(/docs folder/);
    await expect(readVaultDocFile(dir, 'projects/gwp/delivery/docs/r.md', 1000)).rejects.toThrow(
      /docs folder/,
    );
    await expect(readVaultDocFile(dir, 'projects/gwp/docs/run.sh', 1000)).rejects.toThrow(/type/);
    await expect(readVaultDocFile(dir, 'projects/gwp/docs/../../x.md', 1000)).rejects.toThrow();
    await expect(readVaultDocFile(dir, 'projects/gwp/docs/link.md', 1000)).rejects.toThrow();
    await expect(readVaultDocFile(dir, 'projects/gwp/docs/missing.md', 1000)).rejects.toThrow(/no such file/);
  });
});
