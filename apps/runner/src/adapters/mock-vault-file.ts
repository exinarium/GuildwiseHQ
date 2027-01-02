// The mock DevOps engineer's `[vault_file:<PROJECT KEY>:<to>]` step: replace a stored file document under the
// maintenance permission with `aom maintenance vault-file`. Pure helpers, kept apart from mock-agent.ts (which runs
// on import) so they can be unit-tested.
import { basename, extname } from 'node:path';

export interface VaultFileStep {
  project: string;
  to: string;
}

/** The step named in a DevOps request text, e.g. `replace the handbook [vault_file:MVF:docs/files/handbook.html]`. */
export function vaultFileStep(summary: string): VaultFileStep | null {
  const m = /\[vault_file:([A-Za-z0-9]{2,10}):([^\]\s]+)\]/.exec(summary);
  return m ? { project: m[1] as string, to: m[2] as string } : null;
}

/**
 * The file the mock writes: named like the target so its type matches the path (the server refuses a file whose type
 * differs from the path), with a fixed body that says who replaced it.
 */
export function vaultFileContent(to: string): { name: string; title: string; body: string } {
  const name = basename(to);
  const ext = extname(name).toLowerCase();
  const title = ext ? name.slice(0, -ext.length) : name;
  const body =
    ext === '.html' || ext === '.htm'
      ? '<!doctype html>\n<html><body><h1>Replaced by the DevOps engineer</h1></body></html>\n'
      : ext === '.md'
        ? '# Replaced by the DevOps engineer\n'
        : 'Replaced by the DevOps engineer\n';
  return { name, title, body };
}
