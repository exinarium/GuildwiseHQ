import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  APP_API_PREFIX,
  type AppChecks,
  AppPairRequestSchema,
  type AppStatus,
  FixRequestSchema,
  type FixResult,
  fixIdsFor,
  type LinkPairRequest,
  PASSKEY_REGISTRATION_ID,
  type PairRequest,
  type PairResult,
  type PasskeyRegistration,
  type PasskeyStart,
  PasskeyStartRequestSchema,
  v1Report,
} from '@aom/shared';

/**
 * The app API: what the desktop app on this computer reads and asks the running runner.
 *
 * Security contract (tested in test/app-api.test.ts):
 * - Binds 127.0.0.1 only, on the port from app-link.json (never one it picks itself).
 * - Every request: Host exactly `127.0.0.1:<port>` (421), no Origin header at all (403: a web page's fetch always sends
 *   one, the app's main process never does), `Authorization: Bearer <token>` compared by SHA-256 in constant time (401),
 *   body at most 16 KB (413), at most 120 requests a minute (429). No CORS headers.
 * - Nothing secret is returned; the token, pairing codes and pairing links are never logged.
 */
export interface AppApiDeps {
  port: number;
  tokenSha256: string;
  status(): AppStatus | Promise<AppStatus>;
  checks(): Promise<AppChecks>;
  /** Runs runner fixes (the server has already refused every other id). */
  fix(ids: string[]): Promise<FixResult[]>;
  pair(req: PairRequest): Promise<PairResult>;
  /** Pairing with a desktop download link's token (absent: link requests are refused with 400). */
  pairLink?(req: LinkPairRequest): Promise<PairResult>;
  /**
   * Starts the registration of this computer's approval passkey in the runner's own policy folder (absent: 404). The
   * runner already runs as its own account, so the app needs no elevation or path of its own for this.
   */
  passkeyStart?(name: string | undefined): PasskeyStart | Promise<PasskeyStart>;
  /** Where a registration started by `passkeyStart` stands. */
  passkeyState?(id: string): PasskeyRegistration | Promise<PasskeyRegistration>;
  /** The safety choice as the app shows it (absent: 404). Reading changes nothing. */
  safety?(): unknown | Promise<unknown>;
  /** The first safety choice: the body is exactly what the app posted; the answer carries its own status. */
  safetyChoose?(
    body: unknown,
  ): { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
  /** The involvement question as the app shows it (absent: 404). Reading changes nothing. */
  involvement?(): unknown | Promise<unknown>;
  /** The Owner's first involvement answer: written to a sealed record that the runner sends to the server. */
  involvementChoose?(
    body: unknown,
  ): { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
  /** The row-2 answer on a later computer ("Start without asking" for DevOps); written only on this computer. */
  devopsOfferChoose?(
    body: unknown,
  ): { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
  log?: (line: string) => void;
  now?: () => number;
  host?: string;
}

export const APP_API_MAX_BODY = 16 * 1024;
export const APP_API_RATE_PER_MIN = 120;
export const JOB_KEEP_MS = 10 * 60_000;

interface Job {
  state: 'running' | 'done';
  results: FixResult[];
  createdAt: number;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

export function tokenMatches(presented: string, tokenSha256: string): boolean {
  const want = Buffer.from(tokenSha256, 'hex');
  const got = sha256(presented);
  return want.length === got.length && timingSafeEqual(want, got);
}

function send(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

class TooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > APP_API_MAX_BODY) {
        reject(new TooLarge());
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

export function createAppApi(deps: AppApiDeps): { server: Server; handle: typeof handle } {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const expectedHost = `127.0.0.1:${deps.port}`;
  const jobs = new Map<string, Job>();
  let window: { start: number; count: number } = { start: 0, count: 0 };
  let denied: { start: number; count: number } = { start: 0, count: 0 };
  let checking: Promise<AppChecks> | undefined;

  const checksOnce = (): Promise<AppChecks> => {
    if (!checking) checking = deps.checks().finally(() => (checking = undefined));
    return checking;
  };

  const prune = () => {
    const t = now();
    for (const [id, job] of jobs)
      if (job.state === 'done' && t - job.createdAt > JOB_KEEP_MS) jobs.delete(id);
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== expectedHost) return send(res, 421, { error: 'wrong host' });
    if (req.headers.origin !== undefined) return send(res, 403, { error: 'refused' });
    // two budgets: requests without the token (guessing) cannot use up the app's own
    const t = now();
    if (t - window.start >= 60_000) window = { start: t, count: 0 };
    if (t - denied.start >= 60_000) denied = { start: t, count: 0 };
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(auth);
    if (!m?.[1] || !tokenMatches(m[1], deps.tokenSha256)) {
      if (++denied.count > APP_API_RATE_PER_MIN) return send(res, 429, { error: 'too many requests' });
      return send(res, 401, { error: 'not signed in' });
    }
    if (++window.count > APP_API_RATE_PER_MIN) return send(res, 429, { error: 'too many requests' });

    const url = new URL(req.url ?? '/', `http://${expectedHost}`);
    const path = url.pathname.startsWith(`${APP_API_PREFIX}/`)
      ? url.pathname.slice(APP_API_PREFIX.length + 1)
      : '';
    let body: unknown;
    if (req.method === 'POST') {
      try {
        const text = await readBody(req);
        body = text ? JSON.parse(text) : {};
      } catch (err) {
        return send(res, err instanceof TooLarge ? 413 : 400, { error: 'bad request' });
      }
    }
    try {
      if (req.method === 'GET' && path === 'status') return send(res, 200, await deps.status());
      if (req.method === 'GET' && path === 'checks') {
        // The optional and warning states only for an app that asks for them (an older app's parse would fail).
        const checks = await checksOnce();
        return send(
          res,
          200,
          url.searchParams.get('states') === '2' ? checks : { ...checks, report: v1Report(checks.report) },
        );
      }
      if (req.method === 'POST' && path === 'fix') {
        const parsed = FixRequestSchema.safeParse(body);
        if (!parsed.success) return send(res, 400, { error: 'bad request' });
        const { refused } = fixIdsFor('runner', parsed.data.ids);
        if (refused.length) return send(res, 400, { error: 'not a runner fix', refused });
        prune();
        const jobId = randomUUID();
        const job: Job = { state: 'running', results: [], createdAt: now() };
        jobs.set(jobId, job);
        deps
          .fix(parsed.data.ids)
          .then((results) => {
            job.results = results;
          })
          .catch(() => {
            job.results = parsed.data.ids.map((id) => ({
              id,
              ok: false,
              detail: 'The fix stopped with an error.',
            }));
          })
          .finally(() => {
            job.state = 'done';
            job.createdAt = now();
          });
        log(`app: fix ${parsed.data.ids.join(' ')}`);
        return send(res, 202, { jobId });
      }
      const jm = /^jobs\/([0-9a-f-]{36})$/.exec(path);
      if (req.method === 'GET' && jm?.[1]) {
        const job = jobs.get(jm[1]);
        if (!job) return send(res, 404, { error: 'not found' });
        return send(res, 200, { jobId: jm[1], state: job.state, results: job.results });
      }
      if (req.method === 'POST' && path === 'pair') {
        const parsed = AppPairRequestSchema.safeParse(body);
        if (!parsed.success) return send(res, 400, { error: 'bad request' });
        const { server, code, linkToken, name } = parsed.data;
        const named = name !== undefined ? { name } : {};
        // exactly one credential; never logged: only which kind it was
        if (linkToken !== undefined && code === undefined && deps.pairLink) {
          log('app: pairing with a link');
          return send(res, 200, await deps.pairLink({ server, linkToken, ...named }));
        }
        if (code === undefined || linkToken !== undefined) return send(res, 400, { error: 'bad request' });
        log('app: pairing with a code');
        return send(res, 200, await deps.pair({ server, code, ...named }));
      }
      if (req.method === 'POST' && path === 'passkey' && deps.passkeyStart) {
        const parsed = PasskeyStartRequestSchema.safeParse(body);
        if (!parsed.success) return send(res, 400, { error: 'bad request' });
        log('app: approval passkey registration started');
        // the link carries a one-time token: answered to the app, never logged
        return send(res, 200, await deps.passkeyStart(parsed.data.name));
      }
      const pm = /^passkey\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && pm?.[1] && deps.passkeyState) {
        if (!PASSKEY_REGISTRATION_ID.test(pm[1])) return send(res, 400, { error: 'bad request' });
        return send(res, 200, await deps.passkeyState(pm[1]));
      }
      if (req.method === 'GET' && path === 'safety' && deps.safety)
        return send(res, 200, await deps.safety());
      if (req.method === 'POST' && path === 'safety/choose' && deps.safetyChoose) {
        const r = await deps.safetyChoose(body);
        log(`app: safety choice answered ${r.status}`);
        return send(res, r.status, r.body);
      }
      if (req.method === 'GET' && path === 'involvement' && deps.involvement)
        return send(res, 200, await deps.involvement());
      if (req.method === 'POST' && path === 'involvement/choose' && deps.involvementChoose) {
        const r = await deps.involvementChoose(body);
        log(`app: involvement choice answered ${r.status}`);
        return send(res, r.status, r.body);
      }
      if (req.method === 'POST' && path === 'involvement/devops-offer' && deps.devopsOfferChoose) {
        const r = await deps.devopsOfferChoose(body);
        log(`app: devops offer answered ${r.status}`);
        return send(res, r.status, r.body);
      }
      return send(res, 404, { error: 'not found' });
    } catch {
      return send(res, 500, { error: 'The runner could not answer.' });
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res);
  });
  return { server, handle };
}

/** Starts the app API on 127.0.0.1:<port>; resolves with the server once it listens. */
export function startAppApi(deps: AppApiDeps): Promise<Server> {
  const { server } = createAppApi(deps);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, deps.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
