import { z } from 'zod';
import type { ModelTier } from './direct.ts';
import {
  baseUrlEndpointProblem,
  isForbiddenEndpointHost,
  orgCredentialEndpointProblem,
} from './private-endpoints.ts';

/**
 * Claude Code against another backend (docs/RUNNER.md, "Claude Code on Bedrock, Vertex AI or a gateway"): the same harness and
 * sandbox, with the model served by Amazon Bedrock, Google Vertex AI or an Anthropic-compatible gateway (LiteLLM, OpenRouter's
 * Anthropic endpoint, ...). The credential is sealed to the runner like a provider key and put into that agent's process
 * environment only. An agent's model names the backend: `bedrock:<model id>`, `vertex:<model id>`, `gateway:<model id>`.
 */
export const BACKEND_IDS = ['bedrock', 'vertex', 'gateway'] as const;
export const BackendIdSchema = z.enum(BACKEND_IDS);
export type BackendId = z.infer<typeof BackendIdSchema>;

export interface CredentialFieldDef {
  key: string;
  label: string;
  /** The value is a secret: never shown again, never reported, redacted from logs. */
  secret: boolean;
  optional?: boolean;
  multiline?: boolean;
  hint?: string;
  placeholder?: string;
}

export interface BackendModelDef {
  id: string;
  label: string;
  tier: ModelTier;
}

export interface BackendDef {
  id: BackendId;
  /** "Amazon Bedrock". */
  label: string;
  /** What the credential field group is called in settings. */
  credentialLabel: string;
  fields: readonly CredentialFieldDef[];
  /** Shown beside the backend: where the data goes. */
  dataNote: string;
  /** A caution shown wherever a model of this backend is picked. */
  warning?: string;
  /** Built-in model ids (the owner can add more). Empty: the owner types the model ids (a gateway serves what it is set up with). */
  models: readonly BackendModelDef[];
}

/** Shown wherever a model behind a gateway is picked (Anthropic does not support non-Claude models behind Claude Code). */
export const GATEWAY_WARNING =
  'Claude Code is built for Claude models. Other models behind a gateway may follow its tools and instructions less reliably, and Anthropic does not support that setup. Check the first results before you rely on it.';

export const BACKENDS: readonly BackendDef[] = [
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    credentialLabel: 'AWS credentials',
    fields: [
      {
        key: 'region',
        label: 'AWS region',
        secret: false,
        placeholder: 'us-east-1',
        hint: 'Where Bedrock runs your models',
      },
      {
        key: 'bearerToken',
        label: 'Bedrock API key',
        secret: true,
        optional: true,
        hint: 'Use this, or the access key below',
      },
      { key: 'accessKeyId', label: 'AWS access key id', secret: true, optional: true },
      { key: 'secretAccessKey', label: 'AWS secret access key', secret: true, optional: true },
      {
        key: 'sessionToken',
        label: 'AWS session token',
        secret: true,
        optional: true,
        hint: 'Only for temporary credentials',
      },
      {
        key: 'awsProfile',
        label: 'AWS profile on this computer',
        secret: false,
        optional: true,
        hint: 'A profile in the AWS config of the user the Guildwise app runs as (SSO, assume-role or credential_process). The Guildwise app renews its keys itself. Leave the keys empty. Needs AWS CLI v2.',
      },
      {
        key: 'roleArn',
        label: 'IAM role to assume',
        secret: false,
        optional: true,
        hint: 'The Guildwise app assumes this role with the access key above and renews the temporary keys itself.',
      },
      {
        key: 'externalId',
        label: 'External id for the role',
        secret: false,
        optional: true,
        hint: "Only if the role's trust policy asks for one.",
      },
      {
        key: 'baseUrl',
        label: 'Bedrock endpoint URL',
        secret: false,
        optional: true,
        hint: 'Only for a VPC endpoint or a gateway that speaks the Bedrock API',
      },
    ],
    dataNote:
      "Requests go from this computer straight to Amazon Bedrock in your AWS account with the credentials you enter. Guildwise never sees them or the traffic. Anthropic's usage limits of a Claude subscription do not apply; AWS bills the tokens. A DevOps engineer's requests go through the Guildwise app on this computer, which signs them; the credential never enters the DevOps engineer's safety box. With an AWS profile or a role, the Guildwise app gets and renews the temporary keys on this computer.",
    models: [
      { id: 'us.anthropic.claude-opus-5-5', label: 'Claude Opus 5.5 (US profile)', tier: 'large' },
      { id: 'us.anthropic.claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (US profile)', tier: 'medium' },
      {
        id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        label: 'Claude Haiku 4.5 (US profile)',
        tier: 'small',
      },
    ],
  },
  {
    id: 'vertex',
    label: 'Google Vertex AI',
    credentialLabel: 'Google Cloud credentials',
    fields: [
      { key: 'projectId', label: 'Google Cloud project id', secret: false },
      {
        key: 'region',
        label: 'Region',
        secret: false,
        optional: true,
        placeholder: 'global',
        hint: 'global, a multi-region such as eu or us, or a region such as us-east5',
      },
      {
        key: 'serviceAccountJson',
        label: 'Service account key (JSON)',
        secret: true,
        multiline: true,
        hint: 'The JSON key file of a service account with the Vertex AI User role',
      },
      { key: 'baseUrl', label: 'Vertex endpoint URL', secret: false, optional: true },
    ],
    dataNote:
      "Requests go from this computer straight to Google Vertex AI in your Google Cloud project with the service account you enter. Guildwise never sees the key or the traffic. Google Cloud bills the tokens. A DevOps engineer's requests go through the Guildwise app on this computer, which adds a short-lived access token; the key never enters the DevOps engineer's safety box.",
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: 'large' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', tier: 'medium' },
      { id: 'claude-haiku-4-5@20251001', label: 'Claude Haiku 4.5', tier: 'small' },
    ],
  },
  {
    id: 'gateway',
    label: 'Anthropic-compatible gateway',
    credentialLabel: 'Gateway',
    fields: [
      {
        key: 'baseUrl',
        label: 'Gateway URL',
        secret: false,
        placeholder: 'https://litellm.example.com',
        hint: 'Without /v1: Claude Code adds /v1/messages itself. A gateway that speaks the Anthropic Messages API (LiteLLM, OpenRouter https://openrouter.ai/api, a local server such as http://localhost:8080)',
      },
      {
        key: 'authToken',
        label: 'Gateway key',
        secret: true,
        optional: true,
        hint: 'Optional: leave empty for a server that needs none (a local llama-server, Ollama, LM Studio). Sent as "Authorization: Bearer <key>"',
      },
      {
        key: 'authStyle',
        label: 'Send the key as',
        secret: false,
        optional: true,
        hint: 'bearer (default) or x-api-key',
      },
    ],
    dataNote:
      'Requests go from this computer to the gateway you enter. The gateway, and whichever provider it forwards to, are outside Guildwise and see your prompts and code.',
    warning: GATEWAY_WARNING,
    models: [],
  },
];

/**
 * A gateway's base URL as Claude Code needs it. Claude Code appends /v1/messages to ANTHROPIC_BASE_URL itself, so a URL entered
 * with a trailing /v1 (the OpenAI habit) would call /v1/v1/messages. Removes trailing slashes and one trailing "/v1" (any case);
 * every other path (https://host/proxy/anthropic, https://openrouter.ai/api) is kept as it is. Gateway only: an OpenAI-compatible
 * endpoint keeps its /v1. Pure string work: validation is validateBackendFields' job.
 */
export function normalizeGatewayBaseUrl(raw: string | null | undefined): { url: string; removedV1: boolean } {
  const t = (raw ?? '').trim().replace(/\/+$/, '');
  if (!/\/v1$/i.test(t)) return { url: t, removedV1: false };
  return { url: t.slice(0, -3).replace(/\/+$/, ''), removedV1: true };
}

/** The note the form shows when normalizeGatewayBaseUrl removed /v1. */
export const GATEWAY_V1_NOTE = 'Claude Code adds /v1/messages itself, so /v1 was removed.';

export const backendDef = (id: string): BackendDef | undefined => BACKENDS.find((b) => b.id === id);

/** The agent's model for a backend: `bedrock:us.anthropic...` (the model id may itself contain `:`, `/` or `@`). */
export const backendModelId = (backend: BackendId, model: string): string => `${backend}:${model}`;

export function splitBackendModel(id: string): { backend: BackendId; model: string } | null {
  const i = id.indexOf(':');
  if (i < 1) return null;
  const head = id.slice(0, i);
  const model = id.slice(i + 1);
  return model && (BACKEND_IDS as readonly string[]).includes(head)
    ? { backend: head as BackendId, model }
    : null;
}

/** The credential of a backend as the browser seals it and the runner opens it: a flat map of the fields above. */
export const BackendCredentialSchema = z.record(z.string().min(1).max(40), z.string().max(8000));
export type BackendCredential = z.infer<typeof BackendCredentialSchema>;

/** Where a backend credential came from and the workstation owner's private-endpoint allow-list (for the endpoint checks). */
export interface BackendEndpointOptions {
  /** The credential is an organization's: its URL must be https to a public address or a listed private endpoint. */
  orgSourced?: boolean;
  /** The workstation owner's private endpoints (`host:port`). Absent: only the checks that need no list (metadata, link-local). */
  endpoints?: readonly string[];
}

/**
 * Why a backend's endpoint URL (`baseUrl` of a gateway, Bedrock or Vertex) must not be used, or null. Metadata and link-local
 * addresses are refused for every credential; an organization's URL is also refused when it is plain http, on this machine or on a
 * private network, unless the workstation owner listed it (orgCredentialEndpointProblem); the workstation's own URL follows
 * baseUrlEndpointProblem when the allow-list is known.
 */
export function backendEndpointProblem(
  id: BackendId,
  fields: Record<string, string>,
  o: BackendEndpointOptions = {},
): string | null {
  const raw = (fields.baseUrl ?? '').trim();
  if (!raw || !backendDef(id)) return null;
  if (o.orgSourced) return orgCredentialEndpointProblem(raw, o.endpoints ?? []) ?? null;
  if (o.endpoints) return baseUrlEndpointProblem(raw, o.endpoints) ?? null;
  try {
    const h = new URL(raw).hostname;
    return isForbiddenEndpointHost(h)
      ? 'link-local and metadata addresses cannot be used as an endpoint'
      : null;
  } catch {
    return null; // the URL check reports it
  }
}

/**
 * Where a Bedrock credential's keys come from: the stored keys as they are (a Bedrock API key, or an access key pair with an
 * optional session token), a named AWS profile of the workstation (SSO, assume-role or credential_process; resolved by the
 * runner), or a role the runner assumes with the stored key pair. Inferred from the fields; validateBackendFields keeps them
 * apart.
 */
export type BedrockSource =
  | { kind: 'keys' }
  | { kind: 'profile'; profile: string }
  | { kind: 'role'; roleArn: string; externalId?: string };

export function bedrockSourceOf(f: Record<string, string>): BedrockSource {
  const v = (k: string) => (f[k] ?? '').trim();
  if (v('awsProfile')) return { kind: 'profile', profile: v('awsProfile') };
  if (v('roleArn'))
    return {
      kind: 'role',
      roleArn: v('roleArn'),
      ...(v('externalId') ? { externalId: v('externalId') } : {}),
    };
  return { kind: 'keys' };
}

/** An AWS profile name the runner passes to the AWS CLI (never starting with `-`, so it is never read as an option). */
export const AWS_PROFILE_NAME = /^[A-Za-z0-9_.+@][A-Za-z0-9_.+@-]{0,63}$/;
/** An IAM role ARN. */
export const AWS_ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
const AWS_EXTERNAL_ID = /^[\w+=,.@:/-]{2,1224}$/;

/** Why an organization's Bedrock credential cannot use these fields (it names a workstation's AWS profile), or null. */
export function bedrockOrgSourceProblem(fields: Record<string, string>): string | null {
  return (fields.awsProfile ?? '').trim()
    ? "an organization's Bedrock credential cannot use an AWS profile of one computer: use an access key, with a role to assume if you want renewing keys"
    : null;
}

/** Why these field values cannot work, or null. Used by the page before sealing and by the runner before storing. */
export function validateBackendFields(
  id: BackendId,
  fields: Record<string, string>,
  endpointOpts: BackendEndpointOptions = {},
): string | null {
  const def = backendDef(id);
  if (!def) return 'unknown backend';
  const v = (k: string) => (fields[k] ?? '').trim();
  for (const f of def.fields) if (!f.optional && !v(f.key)) return `${f.label} is required`;
  const url = (k: string, label: string): string | null => {
    if (!v(k)) return null;
    try {
      const u = new URL(v(k));
      if (u.protocol !== 'http:' && u.protocol !== 'https:')
        return `${label} must start with http:// or https://`;
      if (u.username || u.password) return `${label} must not contain a user name or password`;
      if (u.search || u.hash) return `${label} must not have a query or a fragment`;
    } catch {
      return `${label} is not a valid URL`;
    }
    const where = backendEndpointProblem(id, fields, endpointOpts);
    return where ? `${label}: ${where}` : null;
  };
  if (id === 'bedrock') {
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(v('region')))
      return 'the AWS region looks wrong (for example us-east-1)';
    const hasKeys = !!v('accessKeyId') && !!v('secretAccessKey');
    const someKey = !!v('accessKeyId') || !!v('secretAccessKey');
    if (v('awsProfile')) {
      const org = endpointOpts.orgSourced ? bedrockOrgSourceProblem(fields) : null;
      if (org) return org;
      if (!AWS_PROFILE_NAME.test(v('awsProfile')))
        return 'the AWS profile name looks wrong (letters, digits and _ . + @ -, not starting with -)';
      if (v('bearerToken') || someKey || v('sessionToken') || v('roleArn'))
        return 'an AWS profile replaces the keys and the role: leave them empty';
      return url('baseUrl', 'the Bedrock endpoint URL');
    }
    if (v('roleArn')) {
      if (!AWS_ROLE_ARN.test(v('roleArn')))
        return 'the IAM role looks wrong (for example arn:aws:iam::123456789012:role/bedrock)';
      if (v('bearerToken')) return 'a Bedrock API key cannot assume a role';
      if (!hasKeys) return 'assuming a role needs an AWS access key';
      if (v('externalId') && !AWS_EXTERNAL_ID.test(v('externalId'))) return 'the external id looks wrong';
      return url('baseUrl', 'the Bedrock endpoint URL');
    }
    if (v('externalId')) return 'an external id is only used with a role to assume';
    if (v('bearerToken') && someKey) return 'enter either a Bedrock API key or an AWS access key, not both';
    if (someKey && !hasKeys) return 'an AWS access key needs both the key id and the secret';
    if (!v('bearerToken') && !hasKeys)
      return 'enter a Bedrock API key, an AWS access key, or an AWS profile of this computer';
    return url('baseUrl', 'the Bedrock endpoint URL');
  }
  if (id === 'vertex') {
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(v('projectId'))) return 'the project id looks wrong';
    if (v('region') && !/^[a-z0-9-]{2,40}$/.test(v('region'))) return 'the region looks wrong';
    try {
      const j = JSON.parse(v('serviceAccountJson')) as { type?: unknown; private_key?: unknown };
      if (j.type !== 'service_account' || typeof j.private_key !== 'string')
        return 'this is not a service account key file';
    } catch {
      return 'the service account key must be the JSON file as is';
    }
    return url('baseUrl', 'the Vertex endpoint URL');
  }
  const bad = url('baseUrl', 'the gateway URL');
  if (bad) return bad;
  if (v('authStyle') && !['bearer', 'x-api-key'].includes(v('authStyle')))
    return 'send the key as "bearer" or "x-api-key"';
  return null;
}

/** What the server may know of a stored backend credential: names, never a secret. */
export function backendDetail(id: BackendId, fields: Record<string, string>): string {
  if (id === 'bedrock') return fields.region ?? '';
  if (id === 'vertex') return [fields.projectId, fields.region || 'global'].filter(Boolean).join(' / ');
  try {
    return new URL(fields.baseUrl ?? '').host;
  } catch {
    return '';
  }
}
