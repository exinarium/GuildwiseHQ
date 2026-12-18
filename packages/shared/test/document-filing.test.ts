import { describe, expect, it } from 'vitest';
import {
  DocFileParamsSchema,
  DocumentDtoSchema,
  documentMayPublish,
  documentPaths,
  documentSecretLabels,
  documentSecretText,
  ListDocumentsQuerySchema,
  RejectDocumentRequestSchema,
  relativeVaultPath,
  renderDocumentFile,
  stripFrontMatter,
} from '../src/index.ts';

describe('documentPaths', () => {
  it('keeps the default layout for normal documents', () => {
    expect(documentPaths({ slug: 'plan' }, 'projects/toy')).toEqual({
      path: 'projects/toy/docs/plan.md',
      filePath: null,
      fileRel: null,
    });
    expect(documentPaths({ slug: 'plan', ext: 'pdf' }, 'projects/toy')).toEqual({
      path: 'projects/toy/docs/plan.md',
      filePath: 'projects/toy/docs/files/plan.pdf',
      fileRel: 'files/plan.pdf',
    });
    expect(documentPaths({ slug: 'plan', ext: 'pdf' }, null).fileRel).toBe('files/plan.pdf');
  });

  it('uses the fixed paths of an adopted document verbatim', () => {
    expect(
      documentPaths(
        {
          slug: 'gw2-06-ada-policy-screens',
          vaultPathFixed: 'projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md',
        },
        'projects/gwp',
      ).path,
    ).toBe('projects/gwp/docs/GW2-06-ADA-POLICY-SCREENS.md');
    expect(
      documentPaths(
        {
          slug: 'gw2-06-ada-policy-boards',
          ext: 'html',
          fileVaultPathFixed: 'projects/gwp/docs/GW2-06-ada-policy-boards.html',
        },
        'projects/gwp',
      ),
    ).toEqual({
      path: 'projects/gwp/docs/gw2-06-ada-policy-boards.md',
      filePath: 'projects/gwp/docs/GW2-06-ada-policy-boards.html',
      fileRel: 'GW2-06-ada-policy-boards.html',
    });
  });

  it('relativeVaultPath walks up when needed', () => {
    expect(relativeVaultPath('a/b/c.md', 'a/d/e.pdf')).toBe('../d/e.pdf');
    expect(relativeVaultPath('a/b/c.md', 'a/b/files/e.pdf')).toBe('files/e.pdf');
  });
});

describe('stripFrontMatter', () => {
  it('removes a leading front matter block only', () => {
    expect(stripFrontMatter('---\ntitle: x\n---\n\n# Body\n')).toBe('# Body\n');
    expect(stripFrontMatter('# No front matter\n---\n')).toBe('# No front matter\n---\n');
    expect(stripFrontMatter('---\r\na: 1\r\n---\r\ntext')).toBe('text');
  });
});

describe('approval', () => {
  it('only unapproved filed documents are kept from the vault', () => {
    expect(documentMayPublish(null)).toBe(true);
    expect(documentMayPublish(undefined)).toBe(true);
    expect(documentMayPublish('approved')).toBe(true);
    expect(documentMayPublish('awaiting')).toBe(false);
    expect(documentMayPublish('rejected')).toBe(false);
  });

  it('a reject needs a reason; the list takes an approval filter', () => {
    expect(RejectDocumentRequestSchema.safeParse({ reason: '  ' }).success).toBe(false);
    expect(RejectDocumentRequestSchema.parse({ reason: 'off topic' }).reason).toBe('off topic');
    expect(ListDocumentsQuerySchema.parse({ approval: 'awaiting' }).approval).toBe('awaiting');
    expect(ListDocumentsQuerySchema.safeParse({ approval: 'maybe' }).success).toBe(false);
  });

  it('doc.file params need a title and a sha256', () => {
    const base = { name: 'a.md', size: 3, sha256: 'a'.repeat(64), title: 'T' };
    expect(DocFileParamsSchema.parse(base).tags).toEqual([]);
    expect(DocFileParamsSchema.safeParse({ ...base, title: '' }).success).toBe(false);
    expect(DocFileParamsSchema.safeParse({ ...base, sha256: 'x' }).success).toBe(false);
  });

  it('the DTO accepts provenance fields and still parses without them', () => {
    const base = {
      id: '11111111-1111-4111-8111-111111111111',
      orgId: '11111111-1111-4111-8111-111111111111',
      projectId: null,
      kind: 'file',
      title: 'T',
      slug: 't',
      status: 'in_review',
      currentVersion: 1,
      approvedVersion: null,
      sourceThreadIds: [],
      publishState: 'none',
      publishedVersion: null,
      vaultPath: null,
      createdBy: null,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    };
    expect(DocumentDtoSchema.parse(base)).not.toHaveProperty('approval');
    const filed = DocumentDtoSchema.parse({
      ...base,
      origin: 'agent',
      filedBy: { kind: 'agent', agentId: base.id, name: 'Barbara', shiftId: null },
      card: { id: base.id, ref: 'GWP-1' },
      approval: { state: 'awaiting' },
    });
    expect(filed.approval?.state).toBe('awaiting');
  });
});

describe('renderDocumentFile provenance', () => {
  const d = {
    id: 'd1',
    title: 'T',
    kind: 'file' as const,
    version: 1,
    status: 'approved' as const,
    content: '',
  };
  it('writes no provenance lines for an owner upload', () => {
    const out = renderDocumentFile(d);
    expect(out).not.toMatch(/filed_by|card:|approved_by/);
  });
  it('writes the provenance lines when set', () => {
    const out = renderDocumentFile({ ...d, filedBy: 'Barbara (GWP-1)', card: 'GWP-1', approvedBy: 'Owner' });
    expect(out).toContain('filed_by: "Barbara (GWP-1)"');
    expect(out).toContain('card: "GWP-1"');
    expect(out).toContain('approved_by: "Owner"');
  });
});

describe('documentSecretText and documentSecretLabels (one rule for the runner and the server)', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it('reads every text attachment type (md, html, csv, json) as UTF-8', () => {
    for (const name of ['a.md', 'b.html', 'c.htm', 'd.csv', 'e.json', 'f.txt'])
      expect(documentSecretText(name, enc('é ✓'))).toBe('é ✓');
  });
  it('reads any other type byte for byte (latin1), never changing the bytes', () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0x00, 0x41]);
    const text = documentSecretText('x.pdf', bytes);
    expect(text).toHaveLength(bytes.length);
    expect([...text].map((c) => c.charCodeAt(0))).toEqual([...bytes]);
    expect(bytes[4]).toBe(0xff);
  });
  it('finds a secret in the text, in a binary file and in the title, once per label', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    expect(documentSecretLabels('a.html', enc(`<p>${token}</p>`)).length).toBeGreaterThan(0);
    expect(documentSecretLabels('a.pdf', enc(`%PDF ${token} ${token}`))).toHaveLength(1);
    expect(documentSecretLabels('a.md', enc('# fine'), [token]).length).toBeGreaterThan(0);
    expect(documentSecretLabels('a.md', enc('# fine'), ['Title'])).toEqual([]);
  });
});
