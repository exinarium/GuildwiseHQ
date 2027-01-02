import type { RunnerConfig } from '../config.ts';
import type { ProviderStore } from '../direct/store.ts';
import type { RunnerPaths } from '../paths.ts';
import type { ClaudeAccountRegistry } from './claude-accounts.ts';
import type { ClaudeAuthMonitor } from './claude-auth.ts';
import { ClaudeCodeAdapter, realClaudeBlocked } from './claude-code.ts';
import type { ClaudeUsageMonitor } from './claude-usage-limit.ts';
import { CodexAdapter, detectCodex } from './codex.ts';
import type { DirectModelOptions } from './direct-model.ts';
import { DirectModelAdapter } from './direct-model.ts';
import { detectGemini, GeminiAdapter } from './gemini.ts';
import type { LoginAccountRegistry } from './login-accounts.ts';
import { MockAdapter } from './mock.ts';
import { detectOpencode, OpencodeAdapter } from './opencode.ts';
import type { RuntimeAdapter } from './types.ts';

/**
 * Adapters enabled by the config: `claude-code` always, `mock` only when `runtimes.mock.enabled`, `direct-model` whenever the
 * runner has a provider store (it reports no providers, and is unavailable, until a key is stored), and `codex` only when the
 * `codex` binary is found (on PATH or at `runtimes.codex.bin`) at start, `gemini` and `opencode` likewise (Linux only, in the runner's own
 * bubblewrap sandbox): installing either later needs a runner restart.
 */
export function buildAdapters(
  config: RunnerConfig,
  paths: RunnerPaths,
  auth?: ClaudeAuthMonitor,
  credentials?: NonNullable<ConstructorParameters<typeof ClaudeCodeAdapter>[2]>['credentials'],
  usage?: ClaudeUsageMonitor,
  accounts?: ClaudeAccountRegistry,
  direct?: { store: ProviderStore; options?: Partial<DirectModelOptions>; onModelsChanged?: () => void },
  /** The named login accounts of Codex and the Gemini CLI (S-A). */
  loginAccounts?: { codex?: LoginAccountRegistry; gemini?: LoginAccountRegistry },
): Map<string, RuntimeAdapter> {
  const adapters = new Map<string, RuntimeAdapter>();
  // Office work only: the model-only runtime and nothing else, so no coding CLI, sandbox, file or shell tool can be built.
  if (config.mode === 'office') {
    if (direct) adapters.set('direct-model', directAdapter(paths, direct));
    return adapters;
  }
  adapters.set(
    'claude-code',
    new ClaudeCodeAdapter(config.runtimes['claude-code'], paths, {
      ...(auth ? { auth } : {}),
      ...(credentials ? { credentials } : {}),
      ...(usage ? { usage } : {}),
      ...(accounts ? { accounts } : {}),
      ...(direct ? { providers: direct.store } : {}),
    }),
  );
  if (config.runtimes.mock?.enabled) adapters.set('mock', new MockAdapter(config.runtimes.mock, paths));
  const codexBin = detectCodex(config.runtimes.codex, { blocked: realClaudeBlocked() });
  if (codexBin) {
    const c = config.runtimes.codex;
    adapters.set(
      'codex',
      new CodexAdapter(
        { enabled: true, authMode: 'login', toolchainPaths: [], ...(c ?? {}), bin: codexBin },
        paths,
        {
          ...(direct?.store ? { store: direct.store } : {}),
          ...(loginAccounts?.codex ? { accounts: loginAccounts.codex } : {}),
          // the one `sandbox.mainCloneShield` switch, for Codex's own profile on Linux too
          mainCloneShield: config.runtimes['claude-code'].mainCloneShield,
        },
      ),
    );
  }
  const geminiBin = detectGemini(config.runtimes.gemini, { blocked: realClaudeBlocked() });
  if (geminiBin) {
    const g = config.runtimes.gemini;
    adapters.set(
      'gemini',
      new GeminiAdapter(
        {
          enabled: true,
          authMode: 'auto',
          toolchainPaths: [],
          extraAllowedDomains: [],
          models: [],
          ...(g ?? {}),
          bin: geminiBin,
        },
        paths,
        direct?.store,
        loginAccounts?.gemini ? { accounts: loginAccounts.gemini } : {},
      ),
    );
  }
  const opencodeBin = detectOpencode(config.runtimes.opencode, { blocked: realClaudeBlocked() });
  if (opencodeBin) {
    const o = config.runtimes.opencode;
    adapters.set(
      'opencode',
      new OpencodeAdapter(
        { enabled: true, toolchainPaths: [], extraAllowedDomains: [], ...(o ?? {}), bin: opencodeBin },
        paths,
        direct?.store,
      ),
    );
  }
  if (direct) adapters.set('direct-model', directAdapter(paths, direct));
  return adapters;
}

function directAdapter(
  paths: RunnerPaths,
  direct: { store: ProviderStore; options?: Partial<DirectModelOptions>; onModelsChanged?: () => void },
): DirectModelAdapter {
  return new DirectModelAdapter({
    store: direct.store,
    root: paths.root,
    ...(direct.options ? { options: direct.options } : {}),
    ...(direct.onModelsChanged ? { onModelsChanged: direct.onModelsChanged } : {}),
  });
}
