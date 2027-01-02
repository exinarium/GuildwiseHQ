import { z } from 'zod';
import { accountScopeOf } from '../accounts/provider-accounts.ts';
import { classifyIp, endpointListed, hostKey, isLoopbackHost } from './private-endpoints.ts';

/**
 * Local model endpoints: a gateway or OpenAI-compatible server on the workstation itself or on its private network (llama-server,
 * Ollama, LM Studio, vLLM). Shift prompts are 40k to 70k tokens, so such a server needs a window of about 80k tokens, and a
 * single-slot server thrashes its prompt cache when several shifts share it: the dispatcher runs at most `maxShifts` shifts at once
 * per local endpoint (per workstation). Cloud backends are never listed here and never capped.
 */
export const MIN_SHIFT_CONTEXT_TOKENS = 80_000;
export const DEFAULT_LOCAL_ENDPOINT_SHIFTS = 1;
export const LOCAL_ENDPOINT_SHIFTS_MAX = 16;
export const LOCAL_ENDPOINT_SCOPES = ['gateway', 'openai-compatible'] as const;
export type LocalEndpointScope = (typeof LOCAL_ENDPOINT_SCOPES)[number];

/** `http://LocalHost:8080/v1` -> `localhost:8080`; `https://[fd00::5]/x` -> `[fd00:0:0:0:0:0:0:5]:443`. Null when unparsable. */
export function endpointKeyOf(baseUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/\.$/, '');
  if (!host) return null;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return `${hostKey(host)}:${port}`;
}

/**
 * This machine or its private network: a loopback or private IP literal, a loopback name (`localhost`, `*.localhost`), or an exact
 * entry of the workstation's private endpoints. A public IP or an unlisted name is not local (a name that resolves to a private
 * address is refused by the egress check unless it is listed). Pure: no DNS lookup.
 */
export function isLocalEndpoint(host: string, port: number, privateEndpoints: readonly string[]): boolean {
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const c = classifyIp(h);
  if (c === 'loopback' || c === 'private') return true;
  if (c) return false;
  if (isLoopbackHost(h)) return true;
  return endpointListed(h, port, privateEndpoints);
}

/** `isLocalEndpoint` for a base URL. */
export function isLocalBaseUrl(baseUrl: string, privateEndpoints: readonly string[]): boolean {
  try {
    const u = new URL(baseUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return isLocalEndpoint(
      u.hostname,
      Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
      privateEndpoints,
    );
  } catch {
    return false;
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US');

/** The warning when the window is known and below the minimum, else null. A warning only: nothing is refused. */
export function contextWarning(tokens: number | null | undefined): string | null {
  if (tokens == null || !Number.isFinite(tokens) || tokens >= MIN_SHIFT_CONTEXT_TOKENS) return null;
  return `Shift prompts are 40k to 70k tokens; this model's window is ${fmt(tokens)} tokens, so shifts will fail or be cut. Give the server or model a window of at least ${fmt(MIN_SHIFT_CONTEXT_TOKENS)} tokens.`;
}

export const CONTEXT_SOURCES = ['llama-server', 'ollama', 'lm-studio', 'vllm', 'model-metadata'] as const;
export type ContextSource = (typeof CONTEXT_SOURCES)[number];

export const EndpointContextSchema = z.object({
  tokens: z.number().int().min(1).max(100_000_000),
  source: z.enum(CONTEXT_SOURCES),
  /** llama-server `total_slots`: the window above is per slot. */
  slots: z.number().int().min(1).max(1024).optional(),
});
export type EndpointContext = z.infer<typeof EndpointContextSchema>;

export const EndpointUseSchema = z.object({
  scope: z.enum(LOCAL_ENDPOINT_SCOPES),
  /** A named account; absent = main. */
  account: z.string().max(32).optional(),
  /** An organization's key slot. */
  orgId: z.uuid().optional(),
});
export type EndpointUse = z.infer<typeof EndpointUseSchema>;

/** One local endpoint as the direct-model runtime reports it (never a key, never the path). */
export const ReportedEndpointSchema = z.object({
  /** `endpointKeyOf` of the base URL. */
  endpoint: z.string().min(3).max(130),
  uses: z.array(EndpointUseSchema).max(40),
  context: EndpointContextSchema.optional(),
  /** `pending`: not probed yet; `unknown`: probed, nothing usable (timeout, error, no field). */
  probe: z.enum(['ok', 'unknown', 'pending']),
});
export type ReportedEndpoint = z.infer<typeof ReportedEndpointSchema>;

/** The owner's setting for one local endpoint of one workstation (`PUT /api/workstations/:id/local-endpoints`). */
export const LocalEndpointSettingSchema = z.object({
  endpoint: z.string().min(3).max(130),
  maxShifts: z.number().int().min(1).max(LOCAL_ENDPOINT_SHIFTS_MAX),
  /** The window entered by hand (used when the endpoint reports none). */
  contextTokens: z.number().int().min(1024).max(100_000_000).nullable(),
});
export type LocalEndpointSetting = z.infer<typeof LocalEndpointSettingSchema>;

/** Identity of a shift for the endpoint rule. */
export interface ShiftEndpointIdentity {
  runtime: string;
  model: string;
  /** The account the shift runs on: `main`, `org`, a named account, or null (main). */
  accountKey?: string | null;
  orgId?: string | null;
  authVia?: 'login' | 'key';
}

/** The local endpoint a shift uses on a workstation, or null (a cloud backend, or not a gateway/OpenAI-compatible scope). */
export function shiftEndpoint(
  shift: ShiftEndpointIdentity,
  endpoints: readonly ReportedEndpoint[] | null | undefined,
): ReportedEndpoint | null {
  if (!endpoints?.length) return null;
  const scope = accountScopeOf(shift.runtime, shift.model, shift.authVia);
  if (scope !== 'gateway' && scope !== 'openai-compatible') return null;
  const key = shift.accountKey ?? 'main';
  const usesOf = (pred: (u: EndpointUse) => boolean) =>
    endpoints.find((e) => e.uses.some((u) => u.scope === scope && pred(u))) ?? null;
  if (key === 'org') return shift.orgId ? usesOf((u) => u.orgId === shift.orgId) : null;
  if (key !== 'main') return usesOf((u) => u.account === key);
  return (
    usesOf((u) => !u.account && !u.orgId) ?? (shift.orgId ? usesOf((u) => u.orgId === shift.orgId) : null)
  );
}

/** The card's own model choice wins over the agent's, when it is meant for the agent's runtime. */
export function shiftModelFor(
  runtime: string,
  model: string,
  override: { model: string; runtime?: string } | null | undefined,
): string {
  if (!override?.model || (override.runtime && override.runtime !== runtime)) return model;
  return override.model;
}
