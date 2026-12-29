import {
  APP_API_PREFIX,
  type AppChecks,
  AppChecksSchema,
  type AppLinkFile,
  AppLinkFileSchema,
  type AppStatus,
  AppStatusSchema,
  type FixJob,
  FixJobSchema,
  type FixResult,
  type LinkPairRequest,
  type PairRequest,
  type PairResult,
  PairResultSchema,
  type PasskeyRegistration,
  PasskeyRegistrationSchema,
  type PasskeyStart,
  PasskeyStartSchema,
} from '@aom/shared';
import { z } from 'zod';
import type { OsKind } from './elevate.ts';
import { type AppInvolvement, AppInvolvementSchema } from './involvement-step.ts';
import { type AppSafety, AppSafetySchema } from './safety-step.ts';

/** Where `guildwise-admin app-link` writes the person's link file. */
export function appLinkPath(os: OsKind, home: string, instance: string | null = null): string {
  const file = `app-link${instance ? `-${instance}` : ''}.json`;
  if (os === 'darwin') return `${home}/Library/Application Support/Guildwise/${file}`;
  if (os === 'win32') return `${home}\\AppData\\Roaming\\Guildwise\\${file}`;
  return `${home}/.config/guildwise/${file}`;
}

export function parseAppLink(text: string): AppLinkFile | null {
  try {
    const r = AppLinkFileSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** `guildwise-admin app-link --stdout` prints notes and then the link as its last JSON line. */
export function pickAppLink(stdout: string): AppLinkFile | null {
  const lines = stdout.split('\n').map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (!line.startsWith('{')) continue;
    const link = parseAppLink(line);
    if (link) return link;
  }
  return null;
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export class AppApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The runner's JSON answer, when it gave one (a reason code, never a secret). */
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/** The typed client of the runner's loopback app API. The token is sent only to 127.0.0.1. */
export class AppApiClient {
  constructor(
    private readonly link: AppLinkFile,
    private readonly fetch: Fetch,
    private readonly timeoutMs = 20_000,
  ) {}

  private async call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(`http://127.0.0.1:${this.link.port}${APP_API_PREFIX}/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.link.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: ctrl.signal,
      });
      if (res.status < 200 || res.status >= 300)
        throw new AppApiError(
          `the Guildwise app answered ${res.status}`,
          res.status,
          await res.json().catch(() => undefined),
        );
      return schema.parse(await res.json());
    } finally {
      clearTimeout(timer);
    }
  }

  status(): Promise<AppStatus> {
    return this.call('GET', 'status', AppStatusSchema);
  }

  checks(): Promise<AppChecks> {
    // states=2: the runner sends the optional and warning states too (an older runner ignores it and sends v1 states)
    return this.call('GET', 'checks?states=2', AppChecksSchema);
  }

  async fix(
    ids: string[],
    pollMs = 1000,
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  ): Promise<FixResult[]> {
    const { jobId } = await this.call('POST', 'fix', z.object({ jobId: z.string().max(60) }), { ids });
    for (;;) {
      const job: FixJob = await this.call('GET', `jobs/${encodeURIComponent(jobId)}`, FixJobSchema);
      if (job.state === 'done') return job.results;
      await sleep(pollMs);
    }
  }

  pair(req: PairRequest | LinkPairRequest): Promise<PairResult> {
    return this.call('POST', 'pair', PairResultSchema, req);
  }

  /** A6: the safety choice of this computer (read only). */
  safety(): Promise<AppSafety> {
    return this.call('GET', 'safety', AppSafetySchema);
  }

  /** The involvement question of this computer's organizations (read only). */
  involvement(): Promise<AppInvolvement> {
    return this.call('GET', 'involvement', AppInvolvementSchema);
  }

  /**
   * A later computer's answer to "Start without asking" for DevOps (row 2). It stays on this computer: the runner
   * relays nothing of it to the server.
   */
  async devopsOfferChoose(
    devopsRequests: 'auto' | 'ask',
  ): Promise<
    { ok: true; devopsOffer: 'auto' | 'ask' | 'closed' } | { ok: false; reason?: string; detail?: string }
  > {
    try {
      const r = await this.call(
        'POST',
        'involvement/devops-offer',
        z.object({ devopsOffer: z.enum(['auto', 'ask', 'closed']) }).passthrough(),
        { devopsRequests },
      );
      return { ok: true, devopsOffer: r.devopsOffer };
    } catch (e) {
      if (!(e instanceof AppApiError)) return { ok: false };
      const body = e.body as { reason?: string; detail?: string } | undefined;
      return {
        ok: false,
        ...(body?.reason ? { reason: body.reason } : {}),
        ...(body?.detail ? { detail: body.detail } : {}),
      };
    }
  }

  /** The Owner's first involvement answer; the runner relays it to the server. */
  async involvementChoose(answer: {
    orgId: string;
    level: string;
    kinds?: Record<string, string>;
    goWithRecommendations?: boolean;
    devopsRequests?: 'auto' | 'ask';
  }): Promise<
    { ok: true; devopsOffer?: 'auto' | 'ask' | 'closed' } | { ok: false; reason?: string; detail?: string }
  > {
    try {
      const r = await this.call(
        'POST',
        'involvement/choose',
        z.object({ devopsOffer: z.enum(['auto', 'ask', 'closed']).optional() }).passthrough(),
        answer,
      );
      return { ok: true, ...(r.devopsOffer ? { devopsOffer: r.devopsOffer } : {}) };
    } catch (e) {
      if (!(e instanceof AppApiError)) return { ok: false };
      const body = e.body as { reason?: string; detail?: string } | undefined;
      return {
        ok: false,
        ...(body?.reason ? { reason: body.reason } : {}),
        ...(body?.detail ? { detail: body.detail } : {}),
      };
    }
  }

  /** A6: the first safety choice, the clicked preset only. The runner answers why when it does not save it. */
  async safetyChoose(
    preset: 'balanced' | 'strict',
  ): Promise<{ ok: true } | { ok: false; reason?: string; detail?: string }> {
    try {
      await this.call('POST', 'safety/choose', z.object({ preset: z.string() }).passthrough(), { preset });
      return { ok: true };
    } catch (e) {
      if (!(e instanceof AppApiError)) return { ok: false };
      const body = e.body as { reason?: string; detail?: string } | undefined;
      return {
        ok: false,
        ...(body?.reason ? { reason: body.reason } : {}),
        ...(body?.detail ? { detail: body.detail } : {}),
      };
    }
  }

  /** The runner (its own account) starts this computer's approval passkey registration: its id and page link. */
  passkeyStart(name?: string): Promise<PasskeyStart> {
    return this.call('POST', 'passkey', PasskeyStartSchema, name === undefined ? {} : { name });
  }

  passkeyState(id: string): Promise<PasskeyRegistration> {
    return this.call('GET', `passkey/${encodeURIComponent(id)}`, PasskeyRegistrationSchema);
  }
}
