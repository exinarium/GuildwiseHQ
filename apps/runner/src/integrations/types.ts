import type {
  GitConnection,
  InstallableRuntime,
  IntegrationKindId,
  IntegrationScope,
  IntegrationState,
  IntegrationStatus,
  McpAuthState,
} from '@aom/shared';
import type { ClaudeAccountRegistry } from '../adapters/claude-accounts.ts';
import type { ProbeResult } from '../adapters/claude-auth.ts';
import type { LoginRuntime } from '../adapters/login-accounts.ts';
import type { AppTokenBroker } from '../apps/broker.ts';
import type { RunnerConfig } from '../config.ts';
import type { GhKeychain } from '../forge/private-gh.ts';
import type { ForgeEnv } from '../forge/types.ts';
import type { Logger } from '../log.ts';
import type { PluginMcpServer } from '../mcp/plugins.ts';
import type { RunnerPaths } from '../paths.ts';
import type { Executor } from '../toolchain/exec.ts';
import type { RunnerUserMode } from './ai-connect.ts';
import type { FoundSignIns } from './ai-found.ts';
import type { ClaudeCredentialStore } from './claude-store.ts';
import type { LoginRuntimeHandle } from './login-runtimes.ts';
import type { InstallResult } from './runtime-install.ts';
import type { LoginSpec } from './session.ts';

/** A connect or remove that did not work: the sentence shown on the page (it never holds a value). */
export interface IntegrationFailure {
  error: string;
  /** `unsupported`, `unavailable`, `refused`, `failed`. */
  code?: string;
  /** The status as it is now, when it is worth showing next to the reason. */
  status?: IntegrationStatus;
}
export type Outcome = IntegrationStatus | IntegrationFailure;
export const isFailure = (o: Outcome): o is IntegrationFailure => 'error' in o;

/** Everything an adapter needs from the machine. Tests inject fakes: nothing here reaches a real provider from a test. */
export interface AdapterEnv {
  /** Runner log (INFO lines about account sign-ins); absent in tests. */
  log?: Logger;
  paths: RunnerPaths;
  forge: ForgeEnv;
  exec: Executor;
  fetch: typeof fetch;
  /**
   * The OS keychain gh shares with a user-wide gh, kept as it was across the private GitHub sign-in. Absent: the
   * platform's own (macOS Keychain; null elsewhere). Null: none to keep.
   */
  ghKeychain?: GhKeychain | null;
  /** The runner's config as it is on disk now. */
  config(): RunnerConfig;
  now(): Date;
  /** The user's home (where `.claude` and `.ssh` live). */
  home: string;
  claudeStore: ClaudeCredentialStore;
  claude: {
    bin(): string;
    /** Tests and the mock runtime never start a real Claude Code (nor ask it anything). */
    blocked?(): boolean;
    /** Probes a candidate credential without saving it (an env overlay). */
    probe(env: NodeJS.ProcessEnv): Promise<ProbeResult>;
    /** Probes the login in force (of an account; default main), updating that account's login state. */
    probeLogin(account?: string): Promise<ProbeResult>;
    /** The login state the runner tracks for an account (default main); `expired` and `none` pause work on it. */
    authState(account?: string): 'ok' | 'expired' | 'none';
    /** After the credential changed: re-probe, mark the account usable again and report it. */
    afterChange(account?: string): Promise<void>;
  };
  /** The Claude accounts of this workstation (main + additional); absent: only the main account exists. */
  claudeAccounts?: ClaudeAccountRegistry;
  /** The login accounts of Codex and the Gemini CLI (S-A); absent: this process cannot manage them. */
  loginRuntimes?: Partial<Record<LoginRuntime, LoginRuntimeHandle>>;
  mcp: {
    discover(): PluginMcpServer[];
    authOf(): (s: PluginMcpServer) => McpAuthState;
  };
  /** Hosts of the repositories on this workstation, by forge (so a self-managed GitLab shows up as an instance). */
  repoHosts(): Partial<Record<'github' | 'gitlab', string[]>>;
  /** Directory the sign-in CLIs run in (never a repository). */
  sessionCwd: string;
  /** The key of one encrypted secrets file (`secrets/sealed-file.ts`), derived from this runner's private key. */
  sealKey?(fileName: string): Buffer;
  /** The automated app token broker of this runner; absent: the adapter builds one from `sealKey`. */
  apps?: AppTokenBroker;
  /** Marks that git/jira state changed, so the legacy reports go out soon. */
  touchRecheck(): void;
  /** The runner-user mode of this install (`dedicated` OS user, or the `current` user); absent: `current`. */
  runnerUserMode?(): RunnerUserMode;
  /** The platform the sign-ins run on; absent: this computer's (`process.platform`). Tests inject it. */
  platform?: NodeJS.Platform;
  /** Sign-ins of the logged-in user found on this computer (facts only); absent: none. */
  foundSignIns?(): Promise<FoundSignIns>;
  /** Installs a missing AI runtime for the runner user; absent: this runner cannot install from the app. */
  installRuntime?(kind: InstallableRuntime): Promise<InstallResult>;
}

export interface IntegrationAdapter {
  readonly kind: IntegrationKindId;
  /** Instances known on this workstation (configured hosts, discovered MCP servers, saved tokens). */
  instances(): Promise<string[]>;
  /** Never throws; never returns a secret. */
  status(instance: string): Promise<IntegrationStatus>;
  /** `fields` methods: save only after the provider accepted the values. */
  connect?(instance: string, method: string, fields: Record<string, string>): Promise<Outcome>;
  /** `interactive` methods: the login to drive. */
  begin?(
    instance: string,
    method: string,
    pre: Record<string, string>,
  ): Promise<LoginSpec | IntegrationFailure>;
  /** Re-checks with the provider and returns the fresh status. */
  test(instance: string): Promise<IntegrationStatus>;
  remove(instance: string): Promise<Outcome>;
  /** AI runtimes: installs the missing program for the runner user (main account only). */
  install?(): Promise<Outcome>;
  /** The scope of this kind for a method (machine-wide logins are limited by the local policy). */
  scopeOf(method?: string): IntegrationScope;
}

export function baseStatus(
  kind: IntegrationKindId,
  instance: string,
  scope: IntegrationScope,
  now: Date,
  state: IntegrationState,
  extra: Partial<IntegrationStatus> = {},
): IntegrationStatus {
  return { kind, instance, scope, state, checkedAt: now.toISOString(), ...extra };
}

/** A git provider's connection (the legacy fact record) as an integration status. */
export function fromGitConnection(
  kind: 'github' | 'gitlab' | 'bitbucket-cloud' | 'azure-devops',
  instance: string,
  scope: IntegrationScope,
  c: GitConnection,
): IntegrationStatus {
  const state: IntegrationState =
    c.state === 'connected'
      ? 'connected'
      : c.state === 'unavailable'
        ? 'unavailable'
        : c.problem === 'token_refused'
          ? 'refused'
          : c.problem === 'unreachable'
            ? 'unreachable'
            : 'not_connected';
  return {
    kind,
    instance,
    scope,
    state,
    checkedAt: c.checkedAt,
    ...(c.method && c.method !== 'ssh'
      ? { method: c.method === 'service-principal' ? 'service_principal' : c.method }
      : {}),
    ...(c.account ? { account: c.account } : {}),
    ...(c.detail ? { detail: c.detail.slice(0, 400) } : {}),
    ...(kind === 'gitlab' || kind === 'azure-devops' ? { site: c.host } : {}),
  };
}

/** The sentence for an error thrown by a provider call: short, never a value. */
export function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200);
}
