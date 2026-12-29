import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Postgres as PID 1 treats a health check orphaned by its timeout (pg_isready exits 2) as a crashed child and restarts
// every connection. An init process in front of it (compose `init: true`, service container `--init`) reaps such
// left-overs, so every Postgres service with a health check must run behind one.

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8');
const COMPOSE_FILE = /^(docker-)?compose(\.[\w-]+)*\.ya?ml$/;
const WORKFLOW_FILE = /\.ya?ml$/;

type Service = { name: string; init: boolean };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPostgres = (image: unknown, health: string) =>
  /(^|\/)(postgres(ql)?|postgis)([:@]|$)/i.test(typeof image === 'string' ? image : '') ||
  /\bpg_isready\b/.test(health);

/** Postgres services with a health check in a compose file, and whether each has `init: true`. */
function composePostgres(text: string): Service[] {
  const doc: unknown = parse(text);
  const services = isObject(doc) && isObject(doc.services) ? doc.services : {};
  const found: Service[] = [];
  for (const [name, service] of Object.entries(services)) {
    if (!isObject(service) || !isObject(service.healthcheck) || service.healthcheck.disable === true)
      continue;
    if (!isPostgres(service.image, JSON.stringify(service.healthcheck.test ?? ''))) continue;
    found.push({ name, init: service.init === true });
  }
  return found;
}

/** Postgres service containers with a health check in a GitHub Actions workflow, and whether each has `--init`. */
function workflowPostgres(text: string): Service[] {
  const doc: unknown = parse(text);
  const jobs = isObject(doc) && isObject(doc.jobs) ? doc.jobs : {};
  const found: Service[] = [];
  for (const [job, body] of Object.entries(jobs)) {
    if (!isObject(body) || !isObject(body.services)) continue;
    for (const [name, service] of Object.entries(body.services)) {
      if (!isObject(service)) continue;
      const options = typeof service.options === 'string' ? service.options : '';
      if (!/(^|\s)--health-cmd(\s|=|$)/.test(options)) continue;
      if (!isPostgres(service.image, options)) continue;
      found.push({ name: `${job}/${name}`, init: /(^|\s)--init(\s|$)/.test(options) });
    }
  }
  return found;
}

const withoutInit = (services: Service[]) => services.filter((s) => !s.init).map((s) => s.name);

const composeFiles = readdirSync(ROOT).filter((file) => COMPOSE_FILE.test(file));
const workflowFiles = readdirSync(`${ROOT}.github/workflows`)
  .filter((file) => WORKFLOW_FILE.test(file))
  .map((file) => `.github/workflows/${file}`);

function allPostgres(): Service[] {
  return [
    ...composeFiles.flatMap((file) =>
      composePostgres(read(file)).map((s) => ({ ...s, name: `${file}:${s.name}` })),
    ),
    ...workflowFiles.flatMap((file) =>
      workflowPostgres(read(file)).map((s) => ({ ...s, name: `${file}:${s.name}` })),
    ),
  ];
}

describe('Postgres services run behind an init process', () => {
  it('gives every Postgres service with a health check an init process', () => {
    expect(withoutInit(allPostgres())).toEqual([]);
  });

  it('covers the known Postgres services, so it cannot pass by finding none', () => {
    const names = allPostgres().map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'docker-compose.prod.yml:postgres',
        'docker-compose.dev.yml:postgres',
        '.github/workflows/ci.yml:server/postgres',
      ]),
    );
  });

  it.each(['docker-compose.prod.yml', 'docker-compose.dev.yml'])(
    'fails when init: true is removed from %s',
    (file) => {
      const text = read(file);
      const mutated = text.replace(/^[ \t]+init: true\n/m, '');
      expect(mutated).not.toBe(text);
      expect(withoutInit(composePostgres(text))).toEqual([]);
      expect(withoutInit(composePostgres(mutated))).toEqual(['postgres']);
    },
  );

  it('fails when --init is removed from the CI Postgres service options', () => {
    const text = read('.github/workflows/ci.yml');
    const mutated = text.replace(/^[ \t]+--init\n/m, '');
    expect(mutated).not.toBe(text);
    expect(withoutInit(workflowPostgres(text))).toEqual([]);
    expect(withoutInit(workflowPostgres(mutated))).toEqual(['server/postgres']);
  });

  it('ignores services that are not Postgres or have no health check, and needs init to be exactly true', () => {
    const compose = `
services:
  redis:
    image: redis:7
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
  plain:
    image: postgres:18
  disabled:
    image: postgres:18
    healthcheck:
      disable: true
  off:
    image: postgis/postgis:16-3.4
    init: false
    healthcheck:
      test: ["CMD-SHELL", "true"]
  custom:
    image: example/db:1
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U x"]
`;
    expect(withoutInit(composePostgres(compose))).toEqual(['off', 'custom']);
  });

  it('matches --init only as a whole option', () => {
    const workflow = `
jobs:
  a:
    services:
      db:
        image: postgres:18
        options: --initial --health-cmd "pg_isready"
      ok:
        image: postgres:18
        options: --health-cmd "pg_isready" --init
      cache:
        image: redis:7
        options: --health-cmd "redis-cli ping"
`;
    expect(withoutInit(workflowPostgres(workflow))).toEqual(['a/db']);
  });
});
