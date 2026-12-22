import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { boxedClaudeEnv, MODEL_PATHS, type ModelProxyPlan } from '../box/launch.ts';
import type { EgressRoute } from '../sandbox/egress-proxy.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import type { HarnessLaunch } from './harness-session.ts';

/**
 * Path-limited edit for Claude Code on Linux (docs/RUNNER.md, "Path-limited edit"): the whole claude process runs in the
 * runner's harness sandbox with a write scope, Claude Code's own sandbox off (never nested). The model is reached through
 * the egress proxy: inside the box's network namespace 127.0.0.1 is the box's own loopback.
 */

/** The route prefix of a gateway backend (any model, a local one included). */
export const GATEWAY_ROUTE = '/gateway';

/** Credential variables a backend session has: they never reach the commands claude starts. */
export const BACKEND_SECRET_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
] as const;

export interface ScopedModelAccess {
  routes: EgressRoute[];
  /** Hosts the claude process itself reaches by CONNECT (Bedrock, Vertex); none for a route. */
  cliHosts: string[];
  /** Set on the claude process (over the session's env, after `dropEnv`). */
  env: Record<string, string>;
  /** Removed from the claude process's env (credentials the route carries instead). */
  dropEnv: string[];
  /** Variables the commands claude starts must not have. */
  unsetForShell: string[];
  /** Files claude reads but its commands must not (the Vertex key file): read-only in the box, hidden from the shell. */
  hiddenFiles: string[];
}

/** Direct Anthropic (login, OAuth token, API key): the model proxy route; no credential in the box. */
export function directModelAccess(plan: ModelProxyPlan, bridgePort: number): ScopedModelAccess {
  return {
    routes: [plan.route],
    cliHosts: [],
    env: boxedClaudeEnv(plan, bridgePort),
    dropEnv: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
    unsetForShell: [],
    hiddenFiles: [],
  };
}

/**
 * A backend session (`backendProcessEnv`). A gateway gets a route that adds its token outside the box (a local or LAN
 * endpoint of this workstation is allowed as the route's upstream; an organization's needs a public https one), and the box
 * gets a stand-in token. Bedrock and Vertex sign their requests, which a header route cannot do: the credential stays in the
 * claude process, the commands it starts never have it, and only the backend's own hosts are reachable.
 */
export function backendModelAccess(i: {
  backend: 'bedrock' | 'vertex' | 'gateway';
  source: 'org' | 'workstation';
  env: Record<string, string>;
  bridgePort: number;
  /** Test hook: the stand-in token. */
  nonce?: string;
}): ScopedModelAccess {
  if (i.backend === 'gateway') {
    const upstream = i.env.ANTHROPIC_BASE_URL;
    if (!upstream) throw new Error('the gateway has no address');
    const apiKey = i.env.ANTHROPIC_API_KEY;
    const token = i.env.ANTHROPIC_AUTH_TOKEN;
    const bearer = `sk-ant-gw-box-${i.nonce ?? randomBytes(24).toString('base64url')}`;
    const headers: Record<string, string> = apiKey
      ? { 'x-api-key': apiKey }
      : token
        ? { authorization: `Bearer ${token}` }
        : {};
    return {
      routes: [
        {
          prefix: GATEWAY_ROUTE,
          upstream,
          headers,
          allowPaths: [...MODEL_PATHS],
          bearer,
          ...(i.source === 'org' ? { orgSourced: true } : { allowPrivateUpstream: true }),
        },
      ],
      cliHosts: [],
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${i.bridgePort}${GATEWAY_ROUTE}`,
        ANTHROPIC_AUTH_TOKEN: bearer,
        DISABLE_AUTOUPDATER: '1',
      },
      dropEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
      unsetForShell: [],
      hiddenFiles: [],
    };
  }
  const hosts: string[] = [];
  const hostOf = (u: string | undefined) => {
    if (!u) return;
    try {
      hosts.push(new URL(u).hostname);
    } catch {
      // not a URL: no host
    }
  };
  if (i.backend === 'bedrock') {
    const region = i.env.AWS_REGION ?? '';
    if (region) hosts.push(`bedrock-runtime.${region}.amazonaws.com`);
    hostOf(i.env.ANTHROPIC_BEDROCK_BASE_URL);
  } else {
    const region = i.env.CLOUD_ML_REGION ?? 'global';
    hosts.push(
      region === 'global' ? 'aiplatform.googleapis.com' : `${region}-aiplatform.googleapis.com`,
      'oauth2.googleapis.com',
    );
    hostOf(i.env.ANTHROPIC_VERTEX_BASE_URL);
  }
  const keyFile = i.env.GOOGLE_APPLICATION_CREDENTIALS;
  return {
    routes: [],
    cliHosts: [...new Set(hosts)],
    env: { DISABLE_AUTOUPDATER: '1' },
    dropEnv: [],
    unsetForShell: [...BACKEND_SECRET_VARS],
    hiddenFiles: keyFile ? [keyFile] : [],
  };
}

const realDir = (p: string): string | null => {
  try {
    return dirname(realpathSync(p));
  } catch {
    return null;
  }
};

/**
 * The mount plan of a path-limited Claude Code session: the working folder read-only except the write scope, the agent's
 * home, scratch, tmp and Claude config dir writable (nothing secret is written there: the login stays outside the box),
 * Claude's and Node's installs, the runner's `aom`, the toolchains and the session files read-only.
 */
export function scopedClaudeSandbox(i: {
  cwd: string;
  writeScope: WriteScope;
  sandbox: { home: string; scratch: string; tmp: string; configDir: string; cacheRoot?: string };
  claudeBin: string;
  aomReadPaths: string[];
  toolchainReadDirs: string[];
  /** Further read-only paths (the session's own settings folder, a backend key file). */
  readonly?: string[];
  readDirs: string[];
  gitDirs: string[];
  mayCommit: boolean;
  ipcSocket?: string;
  nugetFallbackDir?: string;
  linux?: { dotnetShmDir: string; pnpmLockDirs: string[] };
}): HarnessLaunch['sandbox'] {
  const claude = realDir(i.claudeBin);
  const node = realDir(process.execPath);
  return {
    cwd: i.cwd,
    readOnlyCwd: false,
    writeScope: i.writeScope,
    home: i.sandbox.home,
    scratch: i.sandbox.scratch,
    tmp: i.sandbox.tmp,
    ...(i.sandbox.cacheRoot ? { cacheRoot: i.sandbox.cacheRoot } : {}),
    writable: [i.sandbox.configDir],
    readonly: [
      ...new Set([
        ...i.aomReadPaths,
        ...(claude ? [claude] : []),
        ...(node && !node.startsWith('/usr/') ? [node] : []),
        ...i.toolchainReadDirs,
        ...(i.readonly ?? []),
      ]),
    ],
    readDirs: i.readDirs,
    gitDirs: i.gitDirs,
    mayCommit: i.mayCommit,
    ...(i.ipcSocket ? { ipcSocket: i.ipcSocket } : {}),
    ...(i.nugetFallbackDir ? { nugetFallbackDir: i.nugetFallbackDir } : {}),
    ...(i.linux ? { dotnetShmDir: i.linux.dotnetShmDir, pnpmLockDirs: i.linux.pnpmLockDirs } : {}),
  };
}

/** The claude process's env in the box: the session's, minus the credentials the route carries, plus the box's. */
export function scopedClaudeEnv(
  base: Record<string, string>,
  access: ScopedModelAccess,
): Record<string, string> {
  const env = { ...base };
  for (const k of access.dropEnv) delete env[k];
  return { ...env, ...access.env };
}
