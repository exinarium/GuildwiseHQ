import { describe, expect, it } from 'vitest';
import { vaultFileContent, vaultFileStep } from '../src/adapters/mock-vault-file.ts';

describe("the mock DevOps engineer's vault file step", () => {
  it('reads the project key and target path from the request text', () => {
    expect(vaultFileStep('replace the handbook [vault_file:MVF:docs/files/handbook.html]')).toEqual({
      project: 'MVF',
      to: 'docs/files/handbook.html',
    });
    expect(vaultFileStep('replace it [vault_file:MVF:docs/files/handbook.html] (second try)')).toEqual({
      project: 'MVF',
      to: 'docs/files/handbook.html',
    });
  });

  it('is not a vault file step without the token or with a malformed one', () => {
    expect(vaultFileStep('install docker')).toBeNull();
    expect(vaultFileStep('[vault_file:MVF]')).toBeNull();
    expect(vaultFileStep('[vault_file::docs/files/a.html]')).toBeNull();
    expect(vaultFileStep('[vault_file:M:docs/files/a.html]')).toBeNull();
    expect(vaultFileStep('[vault_file:MVF:docs/files/a b.html]')).toBeNull();
    expect(vaultFileStep('[vault_file:MV-F:docs/files/a.html]')).toBeNull();
  });

  it('writes a file of the same type as the target, with a known body', () => {
    expect(vaultFileContent('docs/files/handbook.html')).toEqual({
      name: 'handbook.html',
      title: 'handbook',
      body: '<!doctype html>\n<html><body><h1>Replaced by the DevOps engineer</h1></body></html>\n',
    });
    expect(vaultFileContent('docs/files/notes.md')).toEqual({
      name: 'notes.md',
      title: 'notes',
      body: '# Replaced by the DevOps engineer\n',
    });
    expect(vaultFileContent('docs/files/plan.txt')).toMatchObject({
      name: 'plan.txt',
      title: 'plan',
      body: 'Replaced by the DevOps engineer\n',
    });
  });
});
