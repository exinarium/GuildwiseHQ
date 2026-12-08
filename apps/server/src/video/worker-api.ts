import { RENDER_IDLE_POLL_MS, WORKER_VERSION_HEADER } from '@aom/shared';

/**
 * The render worker's HTTP side of the job API, shared by the video loop (RemoteWorker) and the image loop
 * (ImageWorker): links resolved against AOM_RENDER_SERVER_URL only, the bearer token and the version header, JSON
 * answers, and the backoff after a 429, a 5xx or a network error.
 */

/** A JSON answer of the job API: a result (`status`, `error` text of a failed complete) or `{error: {code, message}}`. */
export interface ApiBody {
  status?: string;
  error?: string | { code?: string; message?: string };
  [key: string]: unknown;
}
export const errorOf = (b: ApiBody | null) => (b && typeof b.error === 'object' ? b.error : undefined);

export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

export const MAX_BACKOFF_MS = 5 * 60_000;

export class WorkerApi {
  private backoff = 0;

  constructor(
    private readonly serverUrl: string,
    /** The worker's bearer token (the push client sends it with each file). */
    readonly token: string,
    readonly version: string | null,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  /**
   * A server-relative link resolved against AOM_RENDER_SERVER_URL. Anything that resolves to another origin (for
   * example `//other.host/...`) is refused, so the bearer token never goes anywhere else.
   */
  resolve(path: string): string {
    const base = new URL(`${this.serverUrl}/`);
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new Error('the server sent a link to another origin; refused');
    return url.toString();
  }

  headers(json = true): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...(this.version ? { [WORKER_VERSION_HEADER]: this.version } : {}),
    };
  }

  async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: ApiBody | null }> {
    const res = await this.doFetch(this.resolve(path), {
      method,
      headers: this.headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text().catch(() => '');
    let json: ApiBody | null = null;
    try {
      json = text ? (JSON.parse(text) as ApiBody) : null;
    } catch {
      json = null;
    }
    if (res.status >= 400)
      throw new HttpFailure(
        res.status,
        errorOf(json)?.code ?? null,
        `${method} ${path.split('?')[0]} -> HTTP ${res.status} ${errorOf(json)?.message ?? text.slice(0, 200)}`,
      );
    return { status: res.status, json };
  }

  /** The wait after a 429, a 5xx or a network error: 15 s doubling to 5 min, reset by the next good answer. */
  nextBackoff(): number {
    this.backoff = this.backoff ? Math.min(this.backoff * 2, MAX_BACKOFF_MS) : RENDER_IDLE_POLL_MS;
    return this.backoff;
  }

  resetBackoff(): void {
    this.backoff = 0;
  }
}
