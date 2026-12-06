import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { CiJob } from '@aom/shared';
import {
  dockerApi,
  downTestServices,
  planTestServices,
  runTestServices,
  type TestRecipe,
  type TestServicesPlan,
} from '../box/test-services.ts';
import { redactSecrets, registerSecret, unregisterSecret } from '../secrets/redact.ts';
import type { CiJobServices } from './run-jobs.ts';

/**
 * A throwaway test Postgres for one CI job, from the test-services setup: an internal network (no internet), the
 * digest-pinned image, and the port bridge to 127.0.0.1. Every job gets a plan name of its own, so two jobs (or a job and
 * the project's recipe services) never tear each other down.
 */

const DIGEST_IMAGE = /^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/;

type Api = ReturnType<typeof dockerApi>;

export interface CiPostgresDeps {
  runId: string;
  /** This runner's instance id (labels and names). */
  instance: string;
  /** The runner's Docker socket (absent: Docker is off here). */
  socket: string | null;
  /** `policy.ceiling.docker`. */
  dockerAllowed: boolean;
  bridgeImage: string | null | undefined;
  /** `config.json ciPostgresImages`: version -> `postgres@sha256:…`. */
  images?: Partial<Record<string, string>>;
  api?: Api;
  run?: (socket: string, plan: TestServicesPlan) => Promise<unknown>;
  down?: (socket: string, plan: TestServicesPlan) => Promise<void>;
  freePort?: () => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  readyTimeoutMs?: number;
}

/** A free loopback port (bind 127.0.0.1:0, read it, close it). */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

/** The image to run: the configured digest, else the official tag pulled through the runner's daemon and read back as a digest. */
export async function resolvePostgresImage(
  api: Api,
  version: string,
  images?: Partial<Record<string, string>>,
): Promise<string> {
  const configured = images?.[version];
  if (configured) {
    if (!DIGEST_IMAGE.test(configured))
      throw new Error(`ciPostgresImages.${version} is not pinned by a digest`);
    return configured;
  }
  const pull = await api('POST', `/images/create?fromImage=postgres&tag=${encodeURIComponent(version)}`);
  if (pull.status >= 300) throw new Error(`postgres:${version} could not be pulled (${pull.status})`);
  const info = await api('GET', `/images/${encodeURIComponent(`postgres:${version}`)}/json`);
  const digests = (info.json as { RepoDigests?: unknown } | null)?.RepoDigests;
  const digest = Array.isArray(digests)
    ? (digests as unknown[]).find(
        (d): d is string =>
          typeof d === 'string' && /^(docker\.io\/)?(library\/)?postgres@sha256:[0-9a-f]{64}$/.test(d),
      )
    : undefined;
  if (!digest) throw new Error(`postgres:${version} has no registry digest on this computer`);
  return `postgres@${digest.split('@')[1]}`;
}

/** Runs `cmd` in a container through the Engine API (never the docker CLI) and returns its exit code. */
export async function dockerExec(api: Api, container: string, cmd: string[]): Promise<number | null> {
  const c = await api('POST', `/containers/${encodeURIComponent(container)}/exec`, {
    Cmd: cmd,
    AttachStdout: false,
    AttachStderr: false,
  });
  const id = (c.json as { Id?: string } | null)?.Id;
  if (c.status >= 300 || !id) return null;
  await api('POST', `/exec/${id}/start`, { Detach: false, Tty: false });
  const j = await api('GET', `/exec/${id}/json`);
  const code = (j.json as { ExitCode?: unknown } | null)?.ExitCode;
  return typeof code === 'number' ? code : null;
}

export const ciServiceKey = (runId: string, ix: number) => `ci${runId.replace(/-/g, '').slice(0, 8)}j${ix}`;

/** Brings up the job's test Postgres (a job declares at most one) and returns its env, forward and teardown. */
export async function ciPostgresUp(d: CiPostgresDeps, job: CiJob, ix: number): Promise<CiJobServices> {
  const pg = job.services.find((s) => s.kind === 'postgres');
  if (!pg) return { env: {}, forwards: [], report: [], down: async () => {} };
  if (!d.socket || !d.dockerAllowed)
    throw new Error('a test Postgres needs Docker, which is off on this computer (local limit)');
  if (!d.bridgeImage)
    throw new Error(
      "a test Postgres needs the port bridge image: set testServicesBridgeImage in the runner's config.json (docs/RUNNER.md, CI runs)",
    );
  const socket = d.socket;
  const api = d.api ?? dockerApi(socket);
  const run = d.run ?? runTestServices;
  const down = d.down ?? downTestServices;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const image = await resolvePostgresImage(api, pg.version, d.images);
  const hostPort = await (d.freePort ?? freeLoopbackPort)();
  const password = randomBytes(18).toString('base64url');
  registerSecret(password);
  const recipe: TestRecipe = {
    services: [
      {
        name: 'postgres',
        image,
        port: 5432,
        hostPort,
        env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: password, POSTGRES_DB: pg.database },
      },
    ],
  };
  const plan = planTestServices({
    instance: d.instance,
    projectKey: ciServiceKey(d.runId, ix),
    recipe,
    recipeText: JSON.stringify(recipe),
    bridgeImage: d.bridgeImage,
    ceilingEgress: false,
  });
  const teardown = () => down(socket, plan);
  try {
    await run(socket, plan);
    const container = plan.services[0]?.name as string;
    const limit = d.readyTimeoutMs ?? 90_000;
    const startedAt = Date.now();
    for (;;) {
      // -h 127.0.0.1: the image's init server listens on the Unix socket only, so this passes on the final server
      const code = await dockerExec(api, container, [
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        pg.database,
      ]);
      if (code === 0) break;
      if (Date.now() - startedAt >= limit)
        throw new Error(`the test Postgres was not ready within ${Math.round(limit / 1000)} s`);
      await sleep(1000);
    }
  } catch (err) {
    await teardown().catch(() => undefined);
    // mask the error text while the password is still known, then drop it: this job never gets a release
    const masked = new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
    unregisterSecret(password);
    throw masked;
  }
  const url = `postgres://postgres:${password}@127.0.0.1:${hostPort}/${pg.database}`;
  return {
    env: {
      [pg.urlEnv]: url,
      PGHOST: '127.0.0.1',
      PGPORT: String(hostPort),
      PGUSER: 'postgres',
      PGPASSWORD: password,
      PGDATABASE: pg.database,
    },
    forwards: [{ name: 'postgres', host: '127.0.0.1', port: hostPort }],
    report: [{ kind: 'postgres', version: pg.version, image }],
    down: teardown,
    release: () => unregisterSecret(password),
  };
}

/** The project label of a CI job's services: exactly what ciServiceKey makes (the run id is a uuid). */
export const CI_SERVICE_KEY = /^ci[0-9a-f]{8}j\d+$/;
/** The name of a CI job's port bridge (`gw-<instance[0..8]>-<ci key>-bridge`; Docker names start with `/`). */
const CI_BRIDGE_NAME = /^\/gw-([0-9a-f]{8})-ci[0-9a-f]{8}j\d+-bridge$/;

/**
 * At start: remove the CI services a crash left behind. Only this runner's own (labelled with this instance) and only a
 * CI job's: a service whose project label is a CI key, or a CI job's port bridge (it has no project label) by its name.
 */
export async function sweepCiServices(api: Api, instance: string, label: string): Promise<number> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`${label}=${instance}`] }));
  const isCiBridge = (c: { Labels?: Record<string, string>; Names?: string[] }) =>
    c.Labels?.['guildwise.role'] === 'port-bridge' &&
    (c.Names ?? []).some((n) => CI_BRIDGE_NAME.exec(n)?.[1] === instance.slice(0, 8));
  let removed = 0;
  const cs = await api('GET', `/containers/json?all=true&filters=${filters}`);
  for (const c of (Array.isArray(cs.json) ? cs.json : []) as Array<{
    Id: string;
    Names?: string[];
    Labels?: Record<string, string>;
  }>) {
    if (!CI_SERVICE_KEY.test(c.Labels?.['guildwise.project'] ?? '') && !isCiBridge(c)) continue;
    await api('DELETE', `/containers/${c.Id}?force=true`).catch(() => undefined);
    removed++;
  }
  const ns = await api('GET', `/networks?filters=${filters}`);
  for (const n of (Array.isArray(ns.json) ? ns.json : []) as Array<{
    Id: string;
    Labels?: Record<string, string>;
  }>) {
    if (!CI_SERVICE_KEY.test(n.Labels?.['guildwise.project'] ?? '')) continue;
    await api('DELETE', `/networks/${n.Id}`).catch(() => undefined);
  }
  return removed;
}
