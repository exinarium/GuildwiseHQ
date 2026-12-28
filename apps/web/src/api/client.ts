import type { ZodType } from 'zod';
import { getActiveOrgId } from '../lib/activeOrg.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * True when the person cancelled "Confirm it's you" (or the question came back unanswered): the guarded request was
 * refused, and the caller should return to the button that asked for it instead of showing an error.
 */
export const isStepUpRefused = (e: unknown): boolean =>
  e instanceof ApiError && e.code === 'step_up_required';

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/**
 * "Confirm it's you" (R5): a guarded request answered 403 `step_up_required` asks this handler (the mounted
 * `StepUpHost`) for a fresh code or password. True: the proof was accepted and the request is sent once more.
 */
export type StepUpHandler = (method: 'totp' | 'password') => Promise<boolean>;
let stepUpHandler: StepUpHandler | null = null;

/** Registers the step-up dialog; returns the function that unregisters it. */
export function setStepUpHandler(handler: StepUpHandler): () => void {
  stepUpHandler = handler;
  return () => {
    if (stepUpHandler === handler) stepUpHandler = null;
  };
}

/**
 * Same-origin JSON fetch with the session cookie. Mutations are JSON-only (server rejects other content types) and
 * the browser sends `Origin` itself. Responses are zod-parsed in dev builds only (docs/ARCHITECTURE.md section 21).
 */
export async function api<T>(method: Method, path: string, body?: unknown, schema?: ZodType<T>): Promise<T> {
  try {
    return await send(method, path, body, schema);
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'step_up_required' || !stepUpHandler) throw e;
    const m = (e.details as { method?: string } | undefined)?.method === 'password' ? 'password' : 'totp';
    if (!(await stepUpHandler(m))) throw e;
    // once: a second step_up_required goes to the caller
    return send(method, path, body, schema);
  }
}

/** The phone width of `useIsMobile`: a coarse hint of where a Desk decision is made (phone or computer). */
const PHONE_QUERY = '(max-width: 767.98px)';

export function deviceHint(): 'phone' | 'computer' {
  return typeof window !== 'undefined' && window.matchMedia?.(PHONE_QUERY).matches ? 'phone' : 'computer';
}

async function send<T>(method: Method, path: string, body?: unknown, schema?: ZodType<T>): Promise<T> {
  const init: RequestInit = { method, credentials: 'include', headers: { accept: 'application/json' } };
  // This tab's organization (section 5): every request says which one it is for.
  const org = getActiveOrgId();
  if (org) (init.headers as Record<string, string>)['x-aom-org'] = org;
  (init.headers as Record<string, string>)['x-aom-device'] = deviceHint();
  if (method !== 'GET' && method !== 'DELETE') {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(`/api${path}`, init);
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(
      res.status,
      err?.code ?? 'http_error',
      err?.message ?? `HTTP ${res.status}`,
      err?.details,
    );
  }
  if (schema && import.meta.env.DEV) {
    const parsed = schema.safeParse(json);
    if (!parsed.success)
      console.warn(`[api] ${method} ${path} response does not match schema`, parsed.error.issues);
  }
  return json as T;
}

export const get = <T>(path: string, schema?: ZodType<T>) => api<T>('GET', path, undefined, schema);
export const post = <T>(path: string, body?: unknown, schema?: ZodType<T>) =>
  api<T>('POST', path, body, schema);
export const patch = <T>(path: string, body?: unknown, schema?: ZodType<T>) =>
  api<T>('PATCH', path, body, schema);
export const put = <T>(path: string, body?: unknown, schema?: ZodType<T>) =>
  api<T>('PUT', path, body, schema);
export const del = <T>(path: string) => api<T>('DELETE', path);

export function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/**
 * Sends a file as the raw request body (an attachment): the name travels in the query, the content type is always
 * `application/octet-stream` (the server decides the real type from the name and the content).
 */
export async function upload<T>(path: string, file: File): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/octet-stream',
  };
  const org = getActiveOrgId();
  if (org) headers['x-aom-org'] = org;
  const res = await fetch(
    `/api${path}${path.includes('?') ? '&' : '?'}name=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      credentials: 'include',
      headers,
      body: file,
    },
  );
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(
      res.status,
      err?.code ?? (res.status === 413 ? 'too_large' : 'http_error'),
      err?.message ?? (res.status === 413 ? 'The file is too large' : `HTTP ${res.status}`),
      err?.details,
    );
  }
  return json as T;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong';
}
