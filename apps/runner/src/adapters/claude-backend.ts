import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BackendId,
  bedrockSourceOf,
  claudeBackendRoleProblem,
  normalizeGatewayBaseUrl,
  splitBackendModel,
  type Usage,
} from '@aom/shared';
import type { AwsKeys } from '../direct/aws-credentials.ts';
import type { BackendConfig } from '../direct/store.ts';

/**
 * Claude Code against Amazon Bedrock, Google Vertex AI or an Anthropic-compatible gateway (docs/RUNNER.md, "Claude Code on
 * Bedrock, Vertex AI or a gateway"). The harness, the sandbox and the permission settings are the ones of every Claude Code shift;
 * only the environment of the claude process changes. Variable names are from code.claude.com/docs (amazon-bedrock,
 * google-vertex-ai, llm-gateway, env-vars), checked on 2026-10-24.
 */

/** The agent's model as the backend and the plain model id it names, or null for a subscription model (`sonnet`). */
export const backendOfModel = (model: string): { backend: BackendId; model: string } | null =>
  splitBackendModel(model);

/**
 * Why this agent cannot run on its backend model, or null: the shared rule (`claudeBackendRoleProblem`), so the server, the web
 * and the runner judge alike. The CEO never takes a backend credential; the DevOps engineer only where the safety box carries
 * the backend's model calls, and its refusal names the guarantees. The one exception is the workstation's own switch "run
 * every agent on this backend" (GWP-462): its owner chose it for this workstation, and the server marks the spec with it only
 * when the switch decided the model.
 */
export function backendRoleProblem(agent: {
  model: string;
  roleKey: string;
  isDevops?: boolean;
  workstationOverride?: { backend: string; model: string } | undefined;
}): string | null {
  const o = agent.workstationOverride;
  const b = backendOfModel(agent.model);
  if (o && b && o.backend === b.backend && o.model === b.model) return null;
  return claudeBackendRoleProblem(agent.model, agent);
}

const FIELD = (c: BackendConfig, k: string): string => (c.fields[k] ?? '').trim();

/**
 * Sent when a gateway is saved without a token: Claude Code asks for /login unless it has one, and a local server ignores it.
 * A public constant, not a credential: never sealed, stored, reported or registered for redaction.
 */
export const GATEWAY_NO_TOKEN = 'no-token';

/**
 * The variables that point Claude Code at the backend, as the claude process sees them (the agent's shell does not: Claude Code
 * strips credentials from it with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, and the sandbox hides the runner's secret folder). Every model alias is pinned to the agent's model: a background call or a subagent that
 * asked for `haiku` or `sonnet` must reach a model this credential can use.
 */
export function backendProcessEnv(
  cred: BackendConfig,
  model: string,
  files: { vertexKeyFile?: string; bedrockKeys?: AwsKeys } = {},
): Record<string, string> {
  const env: Record<string, string> = {
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    // A backend session talks to the backend only: no telemetry, update checks or survey calls to Anthropic.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    // The credential is for the model calls: Claude Code strips it (by variable name and value) from the Bash commands, hooks and
    // MCP servers it starts. Always on for a backend, whatever `scrubSubprocessEnv` says.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  };
  if (cred.id === 'bedrock') {
    env.CLAUDE_CODE_USE_BEDROCK = '1';
    env.AWS_REGION = FIELD(cred, 'region');
    const source = bedrockSourceOf(cred.fields).kind;
    // GWP-561: a profile or role source: the keys the runner got for this session at its start (never AWS_PROFILE: the claude
    // process would then read ~/.aws); without them (a boxed session, whose route signs), no key at all
    if (source !== 'keys') {
      const k = files.bedrockKeys;
      if (k) {
        env.AWS_ACCESS_KEY_ID = k.accessKeyId;
        env.AWS_SECRET_ACCESS_KEY = k.secretAccessKey;
        if (k.sessionToken) env.AWS_SESSION_TOKEN = k.sessionToken;
      }
    } else if (FIELD(cred, 'bearerToken')) env.AWS_BEARER_TOKEN_BEDROCK = FIELD(cred, 'bearerToken');
    else {
      env.AWS_ACCESS_KEY_ID = FIELD(cred, 'accessKeyId');
      env.AWS_SECRET_ACCESS_KEY = FIELD(cred, 'secretAccessKey');
      if (FIELD(cred, 'sessionToken')) env.AWS_SESSION_TOKEN = FIELD(cred, 'sessionToken');
    }
    // The credentials are given: do not let the SDK probe the instance metadata service for others.
    env.AWS_EC2_METADATA_DISABLED = 'true';
    if (FIELD(cred, 'baseUrl')) env.ANTHROPIC_BEDROCK_BASE_URL = FIELD(cred, 'baseUrl');
  } else if (cred.id === 'vertex') {
    env.CLAUDE_CODE_USE_VERTEX = '1';
    env.CLOUD_ML_REGION = FIELD(cred, 'region') || 'global';
    env.ANTHROPIC_VERTEX_PROJECT_ID = FIELD(cred, 'projectId');
    if (files.vertexKeyFile) env.GOOGLE_APPLICATION_CREDENTIALS = files.vertexKeyFile;
    if (FIELD(cred, 'baseUrl')) env.ANTHROPIC_VERTEX_BASE_URL = FIELD(cred, 'baseUrl');
  } else {
    // a backend saved before the /v1 fix still reaches <host>/v1/messages
    env.ANTHROPIC_BASE_URL = normalizeGatewayBaseUrl(FIELD(cred, 'baseUrl')).url;
    const token = FIELD(cred, 'authToken');
    if (token && FIELD(cred, 'authStyle') === 'x-api-key') env.ANTHROPIC_API_KEY = token;
    else env.ANTHROPIC_AUTH_TOKEN = token || GATEWAY_NO_TOKEN;
    // A gateway in front of a non-Anthropic model rejects pre-release `anthropic-beta` headers and the fields that pair with them.
    env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  }
  return env;
}

/**
 * The Vertex service account key, written for the claude process only: `<secrets dir>/vertex-<session>-<random>.json` (mode 0600,
 * created exclusively: an existing file is never reused). The secrets folder is hidden from every agent's shell. The caller removes
 * it when the session ends (`removeVertexKey`) or fails to start; `sweepVertexKeys` removes what a crash left behind.
 */
export function writeVertexKey(secretsDir: string, session: string, json: string): string {
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const file = join(
    secretsDir,
    `vertex-${session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}-${randomBytes(8).toString('hex')}.json`,
  );
  writeFileSync(file, json, { mode: 0o600, flag: 'wx' });
  try {
    chmodSync(file, 0o600);
  } catch {
    // not supported everywhere
  }
  return file;
}

export const removeVertexKey = (file: string | undefined): void => {
  if (file) rmSync(file, { force: true });
};

/**
 * Removes every `vertex-*.json` in the secrets folder. Called when the runner starts: no claude process survives the runner (they
 * are killed with it), so a key file found then belongs to a session that ended abnormally.
 */
export function sweepVertexKeys(secretsDir: string): number {
  let n = 0;
  try {
    for (const f of readdirSync(secretsDir))
      if (/^vertex-.*\.json$/.test(f)) {
        rmSync(join(secretsDir, f), { force: true });
        n++;
      }
  } catch {
    // no secrets folder yet
  }
  return n;
}

/**
 * Usage of a backend session: which key paid (the server counts the organization's against its cap) and a model name the cost
 * tables can judge. Claude Code prices its own tokens with Anthropic's list; for a model behind a gateway that figure is made
 * up, so `costUsd` is dropped there and `gateway:<model>` lets the server flag a non-Claude model "cost unknown".
 */
export function stampBackendUsage(
  u: Usage,
  b: { backend: BackendId; model: string; source: 'org' | 'workstation' },
): Usage {
  const out: Usage = { ...u, keySource: b.source, keyProvider: b.backend };
  if (b.backend === 'gateway') {
    out.model = `gateway:${u.model ?? b.model}`;
    delete out.costUsd;
  } else if (!out.model) {
    out.model = b.model;
  }
  return out;
}
