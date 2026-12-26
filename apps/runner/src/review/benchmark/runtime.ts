import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../../adapters/claude-code.ts';
import type { SandboxState } from '../../adapters/claude-policy.ts';
import { buildAdapters } from '../../adapters/registry.ts';
import type { RuntimeAdapter } from '../../adapters/types.ts';
import { loadConfig } from '../../config.ts';
import { MERGE_REPO_DIR, setMergeRepoRoot } from '../../git/merge-repo.ts';
import {
  ClaudeCredentialStore,
  claudeFile,
  resolveClaudeCredential,
} from '../../integrations/claude-store.ts';
import type { RunnerPaths } from '../../paths.ts';

const UNAVAILABLE: SandboxState = { state: 'unavailable', reason: 'this runtime has no OS sandbox' };

/**
 * The runner's real adapters on the real data dir, wired the way the runner itself wires them (merge repository root,
 * the main Claude credential read from the secrets store). The real paths matter: the reviewer sandbox masks the
 * runner data dir, so its config and secrets stay hidden from the reviewer.
 */
export function realBenchmarkRuntime(paths: RunnerPaths): {
  paths: RunnerPaths;
  adapters: Map<string, RuntimeAdapter>;
  sandboxState: (a: RuntimeAdapter) => SandboxState;
} {
  setMergeRepoRoot(join(paths.root, MERGE_REPO_DIR));
  const store = new ClaudeCredentialStore(claudeFile(paths.secrets));
  const mainCredential = () => {
    const c = resolveClaudeCredential(store, loadConfig(paths.config).runtimes['claude-code']);
    return {
      authMode: c.authMode,
      ...(c.oauthToken ? { oauthToken: c.oauthToken } : {}),
      ...(c.apiKey ? { apiKey: c.apiKey } : {}),
    };
  };
  const adapters = buildAdapters(loadConfig(paths.config), paths, undefined, mainCredential);
  return {
    paths,
    adapters,
    sandboxState: (a) => (a instanceof ClaudeCodeAdapter ? a.sandboxStatus() : UNAVAILABLE),
  };
}
