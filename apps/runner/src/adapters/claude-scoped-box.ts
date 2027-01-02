import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { boxedClaudeEnv, MODEL_PATHS, type ModelProxyPlan, vertexUpstream } from '../box/launch.ts';
import type { EgressRoute } from '../sandbox/egress-proxy.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import { findTranscriptAnywhere, transcriptFile } from '../sessions/registry.ts';
import type { ScopedVault } from './claude-policy.ts';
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
    // the host Claude Code calls for the region (global, the multi-regions us/eu, or a region), from the one
    // region-to-host mapping; a region that is not a plain name gets no host
    const region = i.env.CLOUD_ML_REGION || 'global';
    if (/^[a-z0-9-]+$/.test(region)) hostOf(vertexUpstream(region));
    hosts.push('oauth2.googleapis.com');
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
 * How an agent box binds the working folder: a path-limited role's write scope (the folder read-only except the scope), the
 * whole folder writable, or the whole folder read-only.
 */
export type AgentCwdMode = { kind: 'scope'; scope: WriteScope } | { kind: 'writable' } | { kind: 'readOnly' };

/**
 * The mount plan of a path-limited Claude Code session: the working folder read-only except the write scope, the agent's
 * home, scratch, tmp and the box's own Claude config dir writable (the login stays outside the box; the agent's shared config
 * dir is not bound at all),
 * Claude's and Node's installs, the runner's `aom`, the toolchains and the session files read-only.
 */
export function scopedClaudeSandbox(i: {
  cwd: string;
  /** How the working folder is bound: only the write scope writable, all of it, or none of it. */
  cwdMode: AgentCwdMode;
  /** The role moves its own branch (the builder): otherwise the worktree's HEAD is read-only in the box. */
  movesBranch?: boolean;
  /** `configDir` is the box's own (`openScopedConfigDir`). */
  sandbox: { home: string; scratch: string; tmp: string; configDir: string; cacheRoot?: string };
  /** The session's own settings folder inside it (settings, MCP config, guard files): read-only in the box. */
  ownDir?: string;
  claudeBin: string;
  aomReadPaths: string[];
  toolchainReadDirs: string[];
  /** Further read-only paths (the session's own settings folder, a backend key file). */
  readonly?: string[];
  readDirs: string[];
  /** A card shift: the organization vault clone(s) whose other projects' folders and `.git` the box masks. */
  scopedVaults?: ScopedVault[];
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
    readOnlyCwd: i.cwdMode.kind === 'readOnly',
    ...(i.cwdMode.kind === 'scope' ? { writeScope: i.cwdMode.scope } : {}),
    home: i.sandbox.home,
    scratch: i.sandbox.scratch,
    tmp: i.sandbox.tmp,
    ...(i.sandbox.cacheRoot ? { cacheRoot: i.sandbox.cacheRoot } : {}),
    // the box's own config dir (never the agent's shared one); the session's settings and guard files in it read-only, the
    // subagent guard's clock folder writable again (bound after it: longer path)
    writable: [i.sandbox.configDir, ...(i.ownDir ? [join(i.ownDir, 'subagent-live')] : [])],
    readonly: [
      ...new Set([
        ...(i.ownDir ? [i.ownDir] : []),
        ...i.aomReadPaths,
        ...(claude ? [claude] : []),
        ...(node && !node.startsWith('/usr/') ? [node] : []),
        ...i.toolchainReadDirs,
        ...(i.readonly ?? []),
      ]),
    ],
    readDirs: i.readDirs,
    ...(i.scopedVaults?.length ? { scopedVaults: i.scopedVaults } : {}),
    gitDirs: i.gitDirs,
    mayCommit: i.mayCommit,
    ...(i.movesBranch ? {} : { fenceHead: true }),
    ...(i.ipcSocket ? { ipcSocket: i.ipcSocket } : {}),
    ...(i.nugetFallbackDir ? { nugetFallbackDir: i.nugetFallbackDir } : {}),
    ...(i.linux ? { dotnetShmDir: i.linux.dotnetShmDir, pnpmLockDirs: i.linux.pnpmLockDirs } : {}),
  };
}

/**
 * The box's own Claude config dir, `<agent dir>/config/scoped/<session>`: fresh at every start. The agent's shared config dir
 * (other sessions' transcripts and settings, the private login copy of a chat running alongside) is never bound into the box;
 * only the transcript of the session being resumed is copied in.
 */
export function openScopedConfigDir(i: {
  agentDir: string;
  agentConfigDir: string;
  sessionRef: string;
  cwd: string;
  resumeSessionId?: string;
}): string {
  const safe = i.sessionRef.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 64) || 'session';
  const dir = join(i.agentDir, 'config', 'scoped', safe);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const id = i.resumeSessionId;
  if (id && SAFE_SESSION.test(id)) {
    const src = isPlainFile(transcriptFile(i.agentConfigDir, i.cwd, id))
      ? transcriptFile(i.agentConfigDir, i.cwd, id)
      : findTranscriptAnywhere(i.agentConfigDir, id);
    if (src) {
      const dest = transcriptFile(dir, i.cwd, id);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(src, dest);
    }
  }
  return dir;
}

const SAFE_SESSION = /^[A-Za-z0-9-]{1,64}$/;

const isPlainFile = (p: string): boolean => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

const isPlainDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * At the end of a boxed session: its own transcript (`projects/<key>/<id>.jsonl` of the session id Claude reported, a regular
 * file, never followed through a symlink) goes back to the agent's config dir, so a later shift resumes it as any other; then
 * the box's dir is removed. Nothing else leaves the box: the box's config dir is writable from inside it, so another session's
 * transcript or any other file there may be forged. Without a valid session id nothing is copied back.
 */
export function closeScopedConfigDir(
  dir: string,
  agentConfigDir: string,
  own: { cwd: string; sessionId?: string },
): void {
  try {
    const id = own.sessionId;
    if (!id || !SAFE_SESSION.test(id) || !isPlainDir(join(dir, 'projects'))) return;
    const atCwd = transcriptFile(dir, own.cwd, id);
    const src = isPlainDir(dirname(atCwd)) && isPlainFile(atCwd) ? atCwd : findTranscriptAnywhere(dir, id);
    if (!src) return;
    const to = join(agentConfigDir, 'projects', basename(dirname(src)));
    if (existsSync(to) && !isPlainDir(to)) return;
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const dest = join(to, `${id}.jsonl`);
    if (existsSync(dest) && !isPlainFile(dest)) return;
    copyFileSync(src, dest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
