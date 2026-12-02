import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { TEST_SERVICE_HOSTS, testServiceDomain } from '@aom/shared';
import type { TestServicesSeen } from '../sandbox/test-services.ts';
import { HOST_PORT_LABEL, isPostgresImage, MIN_POSTGRES_SHM_BYTES } from './postgres-shm.ts';

/**
 * The doctor's shared-memory check for Postgres test services (docs/RUNNER.md "Local test services"). It finds the
 * container behind each declared loopback port on the Docker daemons this user can read and reports its /dev/shm size.
 * Read-only: GET /containers/json and GET /containers/{id}/json only, never a change to a container.
 */

export interface ShmContainer {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
  /** Published TCP ports (`Ports[].PublicPort`). */
  publicPorts: number[];
  /** `HostConfig.ShmSize` in bytes (0 or absent: the daemon default). */
  shmSize?: number;
  /** `HostConfig.IpcMode`. */
  ipcMode?: string;
  /** Some mount has `/dev/shm` as its destination. */
  shmMounted?: boolean;
}

export interface ShmDoctorLine {
  ok: true | 'warn';
  name: string;
  detail: string;
}

const NAME = 'test service shm';
const MB = 1024 * 1024;
const LOOKS_LIKE_POSTGRES = /postgres|pg/i;

const fix =
  'Fix: set shm_size: 1g on the service and run docker compose -f docker-compose.dev.yml up -d --force-recreate postgres, ' +
  'or recreate the container with --shm-size=1g (see docs/RUNNER.md "Local test services").';

/** The declared loopback ports, for filtering the containers worth inspecting. */
export function declaredPorts(seen: Record<string, TestServicesSeen> | undefined): Set<number> {
  const out = new Set<number>();
  for (const { decisions } of Object.values(seen ?? {}))
    for (const d of decisions ?? [])
      if ((TEST_SERVICE_HOSTS as readonly string[]).includes(d.host)) out.add(d.port);
  return out;
}

function findContainer(containers: ShmContainer[], port: number): ShmContainer | undefined {
  const byLabel = containers.find((c) => c.labels[HOST_PORT_LABEL] === String(port));
  if (byLabel) return byLabel;
  const published = containers.filter(
    (c) => c.publicPorts.includes(port) && c.labels['guildwise.role'] !== 'port-bridge',
  );
  return published.find((c) => isPostgresImage(c.image)) ?? published[0];
}

/** One line per declared loopback service that is (or looks like) Postgres. Never a FAIL, never a guessed warning. */
export function shmDoctorLines(
  seen: Record<string, TestServicesSeen> | undefined,
  containers: ShmContainer[] | null,
): ShmDoctorLine[] {
  const out: ShmDoctorLine[] = [];
  for (const [project, { decisions }] of Object.entries(seen ?? {}).sort(([a], [b]) => a.localeCompare(b)))
    for (const d of decisions ?? []) {
      if (!(TEST_SERVICE_HOSTS as readonly string[]).includes(d.host)) continue;
      const who = `${project} ${d.name} ${testServiceDomain(d)}`;
      const c = containers ? findContainer(containers, d.port) : undefined;
      if (!c) {
        if (LOOKS_LIKE_POSTGRES.test(d.name))
          out.push({
            ok: true,
            name: NAME,
            detail:
              `${who} shared memory not checked: no running container publishing this port on a Docker daemon this ` +
              `user can read (check with docker inspect -f '{{.HostConfig.ShmSize}}' <container>)`,
          });
        continue;
      }
      if (!isPostgresImage(c.image)) continue;
      const ipc = c.ipcMode ?? '';
      if (ipc === 'host' || ipc.startsWith('container:') || c.shmMounted) {
        out.push({
          ok: true,
          name: NAME,
          detail: `${who} shared memory not checked: /dev/shm is not the container's own (container ${c.name})`,
        });
        continue;
      }
      if (!c.shmSize) {
        out.push({
          ok: true,
          name: NAME,
          detail: `${who} shared memory not checked: daemon default size (container ${c.name})`,
        });
        continue;
      }
      const size = `${Math.round(c.shmSize / MB)} MB`;
      if (c.shmSize < MIN_POSTGRES_SHM_BYTES)
        out.push({
          ok: 'warn',
          name: NAME,
          detail:
            `${who}: container ${c.name} has ${size} of shared memory (/dev/shm); a Postgres used by parallel E2E needs ` +
            `at least 512 MB, or it fails with "could not resize shared memory segment". ${fix}`,
        });
      else out.push({ ok: true, name: NAME, detail: `${who} shared memory ${size} (container ${c.name})` });
    }
  return out;
}

/** The Docker sockets to try, in order, deduplicated, only those that exist. */
export function shmSockets(o: {
  policySocket: string | null;
  env: NodeJS.ProcessEnv;
  uid: number | null;
  exists?: (p: string) => boolean;
}): string[] {
  const exists = o.exists ?? existsSync;
  const host = o.env.DOCKER_HOST;
  const candidates = [
    o.policySocket,
    host?.startsWith('unix://') ? host.slice('unix://'.length) : null,
    o.uid === null ? null : `/run/user/${o.uid}/docker.sock`,
    '/var/run/docker.sock',
  ];
  const out: string[] = [];
  for (const c of candidates) {
    if (!c || out.includes(c)) continue;
    try {
      if (exists(c)) out.push(c);
    } catch {
      // unreadable: skip
    }
  }
  return out;
}

const BODY_MAX = 4 * 1024 * 1024;

/** One GET on the Engine API with a hard timeout. Null on any error, timeout or non-2xx status. Never throws. */
function dockerGet(socket: string, path: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let req: ReturnType<typeof httpRequest> | undefined;
    const timer = setTimeout(() => {
      req?.destroy(new Error('timeout'));
      finish(null);
    }, timeoutMs);
    try {
      req = httpRequest(
        { socketPath: socket, path: `/v1.43${path}`, method: 'GET', headers: { host: 'docker' } },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > BODY_MAX) {
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(c);
          });
          res.on('error', () => finish(null));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) return finish(null);
            try {
              finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              finish(null);
            }
          });
        },
      );
      req.on('error', () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

interface ListEntry {
  Id?: string;
  Names?: string[];
  Image?: string;
  Labels?: Record<string, string> | null;
  Ports?: Array<{ PublicPort?: number; Type?: string }> | null;
}
interface InspectEntry {
  HostConfig?: { ShmSize?: number; IpcMode?: string };
  Mounts?: Array<{ Destination?: string }> | null;
}

async function readSocket(
  socket: string,
  ports: Set<number>,
  timeoutMs: number,
): Promise<ShmContainer[] | null> {
  const list = await dockerGet(socket, '/containers/json', timeoutMs);
  if (!Array.isArray(list)) return null;
  const candidates = (list as ListEntry[])
    .filter((e) => typeof e?.Id === 'string')
    .map((e) => ({
      id: e.Id as string,
      name: (e.Names?.[0] ?? e.Id ?? '').replace(/^\//, ''),
      image: typeof e.Image === 'string' ? e.Image : '',
      labels: e.Labels && typeof e.Labels === 'object' ? e.Labels : {},
      publicPorts: (e.Ports ?? [])
        .filter((p) => (p.Type ?? 'tcp') === 'tcp' && typeof p.PublicPort === 'number')
        .map((p) => p.PublicPort as number),
    }))
    .filter(
      (c) =>
        c.publicPorts.some((p) => ports.has(p)) ||
        (c.labels[HOST_PORT_LABEL] !== undefined && ports.has(Number(c.labels[HOST_PORT_LABEL]))),
    );
  return Promise.all(
    candidates.map(async (c): Promise<ShmContainer> => {
      const j = (await dockerGet(
        socket,
        `/containers/${encodeURIComponent(c.id)}/json`,
        timeoutMs,
      )) as InspectEntry | null;
      if (!j || typeof j !== 'object') return c;
      const hc = j.HostConfig ?? {};
      return {
        ...c,
        ...(typeof hc.ShmSize === 'number' ? { shmSize: hc.ShmSize } : {}),
        ...(typeof hc.IpcMode === 'string' ? { ipcMode: hc.IpcMode } : {}),
        ...((j.Mounts ?? []).some((m) => m?.Destination === '/dev/shm') ? { shmMounted: true } : {}),
      };
    }),
  );
}

/**
 * The running containers on the given sockets that publish (or are labelled with) one of `ports`, with their shared
 * memory settings. Sockets are read in parallel; `null` when none answered. Never throws.
 */
export async function readShmContainers(
  sockets: string[],
  ports: Set<number>,
  timeoutMs = 2000,
): Promise<ShmContainer[] | null> {
  if (sockets.length === 0 || ports.size === 0) return sockets.length === 0 ? null : [];
  const per = await Promise.all(sockets.map((s) => readSocket(s, ports, timeoutMs).catch(() => null)));
  const answered = per.filter((p): p is ShmContainer[] => p !== null);
  return answered.length === 0 ? null : answered.flat();
}
