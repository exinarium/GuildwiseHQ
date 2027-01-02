import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAccountRegistry } from '../adapters/claude-accounts.ts';
import { probeClaudeLogin } from '../adapters/claude-auth.ts';
import { realClaudeBlocked } from '../adapters/claude-code.ts';
import { codexMainFolder, detectCodex } from '../adapters/codex.ts';
import { detectGemini, geminiMainFolder } from '../adapters/gemini.ts';
import { CODEX_DEF, GEMINI_DEF, LoginAccountRegistry } from '../adapters/login-accounts.ts';
import { AppTokenBroker } from '../apps/broker.ts';
import { AppKeyStore } from '../apps/store.ts';
import { loadConfig } from '../config.ts';
import { touchRecheck } from '../forge/connect.ts';
import { SshSettingsStore } from '../forge/ssh.ts';
import { FileTokenStore } from '../forge/tokens.ts';
import { discoverPluginMcpServers, mcpAuthStates } from '../mcp/plugins.ts';
import type { RunnerPaths } from '../paths.ts';
import { PolicyStore } from '../policy/store.ts';
import { fileKeyOf } from '../secrets/keys.ts';
import { realExecutor } from '../toolchain/exec.ts';
import { ClaudeCredentialStore, claudeFile, resolveClaudeCredential } from './claude-store.ts';
import { buildIntegrationAdapters } from './index.ts';
import type { AdapterEnv, IntegrationAdapter } from './types.ts';

/**
 * The adapters for a command line that runs without a Runner process (`aom-runner jira-connect`, `auth`, `integrations`):
 * the same `connect()`, `remove()` and `status()` the Integrations page uses, so the CLI and the web share one path and
 * one set of checks. A running runner notices the change by the recheck marker within seconds.
 */
export function headlessEnv(paths: RunnerPaths, overrides: Partial<AdapterEnv> = {}): AdapterEnv {
  const config = () => loadConfig(paths.config);
  // the sealed git-tokens.json needs the runner's file key; not exposed as `sealKey` (that would enable other connects)
  const keyOf = overrides.sealKey ?? fileKeyOf(paths.secrets);
  const claudeStore = new ClaudeCredentialStore(claudeFile(paths.secrets));
  const claudeAccounts = new ClaudeAccountRegistry({
    home: homedir(),
    root: paths.root,
    secretsDir: paths.secrets,
    accounts: () => config().runtimes['claude-code'].accounts,
    mainCredential: () => resolveClaudeCredential(claudeStore, config().runtimes['claude-code']),
  });
  const codexAccounts = new LoginAccountRegistry({
    def: CODEX_DEF,
    home: homedir(),
    stateFile: join(paths.root, 'codex-accounts-state.json'),
    accounts: () => config().runtimes.codex?.accounts ?? [],
    mainFolder: () => codexMainFolder(config().runtimes.codex, homedir()),
  });
  const geminiAccounts = new LoginAccountRegistry({
    def: GEMINI_DEF,
    home: homedir(),
    stateFile: join(paths.root, 'gemini-accounts-state.json'),
    accounts: () => config().runtimes.gemini?.accounts ?? [],
    mainFolder: () => geminiMainFolder(config().runtimes.gemini, homedir()),
  });
  return {
    paths,
    forge: {
      exec: realExecutor,
      fetch: globalThis.fetch,
      tokens: new FileTokenStore(join(paths.secrets, 'git-tokens.json'), keyOf),
      ssh: {
        settings: new SshSettingsStore(join(paths.secrets, 'git-ssh.json')),
        knownHosts: join(paths.secrets, 'known_hosts'),
      },
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
    },
    exec: realExecutor,
    fetch: globalThis.fetch,
    config,
    now: () => new Date(),
    home: homedir(),
    claudeStore,
    claude: {
      bin: () => config().runtimes['claude-code'].bin,
      blocked: () => realClaudeBlocked(),
      probe: async (env) =>
        realClaudeBlocked()
          ? 'unknown'
          : probeClaudeLogin({ bin: config().runtimes['claude-code'].bin, env }),
      probeLogin: async (key) => {
        if (realClaudeBlocked()) return 'unknown';
        const cc = config().runtimes['claude-code'];
        const account = claudeAccounts.get(key ?? 'main');
        if (!account) return 'unknown';
        const r = await probeClaudeLogin({ bin: cc.bin, env: account.probeEnv() });
        if (r === 'ok') account.auth.markOk();
        return r;
      },
      authState: (key) => claudeAccounts.get(key ?? 'main')?.auth.state ?? 'ok',
      afterChange: async () => undefined,
    },
    claudeAccounts,
    loginRuntimes: {
      codex: {
        registry: codexAccounts,
        bin: () => detectCodex(config().runtimes.codex, { blocked: realClaudeBlocked() }),
        afterChange: () => undefined,
      },
      gemini: {
        registry: geminiAccounts,
        bin: () => detectGemini(config().runtimes.gemini, { blocked: realClaudeBlocked() }),
        afterChange: () => undefined,
      },
    },
    mcp: { discover: () => discoverPluginMcpServers(), authOf: () => mcpAuthStates() },
    repoHosts: () => ({}),
    sessionCwd: join(paths.root, 'tmp', 'integrations'),
    touchRecheck: () => touchRecheck(paths.secrets),
    // the same source and default as the running runner: the policy's runner-user mode, read only when asked
    runnerUserMode: () => {
      try {
        return new PolicyStore().get().runnerUser?.mode ?? 'current';
      } catch {
        return 'current';
      }
    },
    // the CLI's own broker for `apps connect|test|list`: the key sealed with the runner's file key, tokens in memory only
    apps: new AppTokenBroker({
      store: new AppKeyStore(paths.secrets, keyOf),
      fetch: globalThis.fetch,
      now: Date.now,
    }),
    ...overrides,
  };
}

export function headlessAdapters(paths: RunnerPaths, overrides: Partial<AdapterEnv> = {}) {
  const env = headlessEnv(paths, overrides);
  return { env, adapters: buildIntegrationAdapters(env) as Map<string, IntegrationAdapter> };
}
