import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_SCOPES,
  buildOpenApiDocument,
  type CollectedRoute,
  OPENAPI_PATH,
  PUBLIC_API_DOCS,
  PUBLIC_API_OPERATIONS,
  PUBLIC_EVENT_DATA,
  PUBLIC_EVENT_EXAMPLES,
  PUBLIC_EVENT_TYPES,
  stringifyOpenApi,
  validateOpenApiStructure,
} from '@aom/shared';
import { Validator } from '@seriousme/openapi-schema-validator';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicApiRoutes } from '../src/routes/public-api.ts';
import { publicApiAdaRoutes } from '../src/routes/public-api-ada.ts';
import { publicApiRunRoutes } from '../src/routes/public-api-runs.ts';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/**
 * The OpenAPI description of the scoped-key API: valid, equal to the committed file, and equal to the routes the
 * server registers (none missing, none extra).
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const filePath = join(repoRoot, OPENAPI_PATH);

let w: World;
let routes: CollectedRoute[];
let doc: Record<string, any>;

const norm = (url: string) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const opKey = (method: string, url: string) => `${method.toUpperCase()} ${norm(url)}`;

beforeAll(async () => {
  w = await createWorld();
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const collected: CollectedRoute[] = [];
  app.addHook('onRoute', (r) => {
    if (!r.url.startsWith('/api/v1/')) return;
    if (r.url.startsWith('/api/v1/blog') || r.url.startsWith('/api/v1/social')) return;
    for (const m of [r.method].flat()) {
      if (m === 'HEAD') continue;
      collected.push({ method: m, url: r.url, schema: r.schema as CollectedRoute['schema'] });
    }
  });
  await app.register(publicApiRoutes(w.t.app.ctx));
  await app.register(publicApiAdaRoutes(w.t.app.ctx));
  await app.register(publicApiRunRoutes(w.t.app.ctx));
  await app.ready();
  await app.close();
  routes = collected;
  doc = buildOpenApiDocument({ routes });
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const documented = () => {
  const out = new Map<string, any>();
  for (const [p, item] of Object.entries<any>(doc.paths))
    for (const [m, op] of Object.entries<any>(item)) out.set(opKey(m, `/api/v1${p}`), op);
  return out;
};

describe('OpenAPI description of /api/v1', () => {
  it('is a valid OpenAPI 3.1 document', () => {
    expect(validateOpenApiStructure(doc)).toEqual([]);
  });

  it('passes the OpenAPI 3.1 schema validator', async () => {
    const result = await new Validator().validate(JSON.parse(JSON.stringify(doc)));
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('is the committed file (regenerate with UPDATE_OPENAPI=1)', () => {
    const text = stringifyOpenApi(doc);
    if (process.env.UPDATE_OPENAPI === '1') writeFileSync(filePath, text);
    expect(
      existsSync(filePath) && readFileSync(filePath, 'utf8') === text,
      `${OPENAPI_PATH} is stale: run UPDATE_OPENAPI=1 pnpm --filter @aom/server exec vitest run public-api-openapi`,
    ).toBe(true);
  });

  it('documents every registered route', () => {
    const d = documented();
    expect(routes.length).toBeGreaterThan(40);
    for (const r of routes)
      expect(d.has(opKey(r.method, r.url)), `${opKey(r.method, r.url)} is not documented`).toBe(true);
  });

  it('documents no route that does not exist', () => {
    const registered = new Set(routes.map((r) => opKey(r.method, r.url)));
    for (const k of documented().keys()) {
      expect(registered.has(k), `${k} is documented but not registered`).toBe(true);
      const [method, url] = k.split(' ') as [string, string];
      expect(w.t.app.hasRoute({ method: method as any, url: url.replace(/\{(\w+)\}/g, ':$1') }), k).toBe(
        true,
      );
    }
  });

  it('is built only from PUBLIC_API_OPERATIONS: every operationId is a row and every row is documented once', async () => {
    const ids = Object.keys(PUBLIC_API_OPERATIONS);
    const operationIds = [...documented().values()].map((o) => o.operationId);
    expect([...operationIds].sort()).toEqual([...ids].sort());
    expect(Object.keys(PUBLIC_API_DOCS).sort()).toEqual([...ids].sort());
    const shared = await import('@aom/shared');
    expect(shared).not.toHaveProperty('DOC_ONLY_OPERATIONS');
    expect(shared).not.toHaveProperty('documentedOperations');
  });

  it('has a table row for every key-authenticated route, with its method and path', () => {
    const rows = new Set(Object.values(PUBLIC_API_OPERATIONS).map((o) => opKey(o.method, o.path)));
    for (const r of routes)
      expect(rows.has(opKey(r.method, r.url)), `${opKey(r.method, r.url)} has no row`).toBe(true);
  });

  it.each([
    ['events.list', 'GET', '/events'],
    ['events.stream', 'GET', '/events/stream'],
    ['webhooks.list', 'GET', '/webhooks'],
    ['webhooks.get', 'GET', '/webhooks/{id}'],
    ['webhooks.deliveries.list', 'GET', '/webhooks/{id}/deliveries'],
  ])('documents the event and webhook read %s from its table row', (id, method, path) => {
    expect(PUBLIC_API_OPERATIONS[id]).toMatchObject({
      method,
      path: `/api/v1${path}`,
      scope: 'events:subscribe',
    });
    expect(doc.paths[path]?.[method.toLowerCase()]?.operationId).toBe(id);
  });

  it('declares no /api/v1 route outside the public API files', () => {
    const allowed = /^routes\/(blog-api\.ts|public-api[^/]*\.ts|public-api\/)/;
    const srcRoot = join(repoRoot, 'apps/server/src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(srcRoot);
    const offenders = files.filter((f) => {
      const rel = relative(srcRoot, f).replaceAll('\\', '/');
      if (allowed.test(rel)) return false;
      return /['"`]\/api\/v1\/(?!blog|social)[A-Za-z]/.test(
        readFileSync(f, 'utf8')
          .split('\n')
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .join('\n'),
      );
    });
    expect(offenders).toEqual([]);
  });

  it('gives every operation its error responses, its scope and the Idempotency-Key on writes', () => {
    for (const [k, op] of documented()) {
      for (const code of ['400', '401', '403', '404', '422', '429'])
        expect(op.responses[code], `${k} ${code}`).toBeDefined();
      const row = PUBLIC_API_OPERATIONS[op.operationId]!;
      if (row.rateClass === 'write') {
        expect(op.responses['409'], k).toBeDefined();
        expect(JSON.stringify(op.parameters), k).toContain('IdempotencyKey');
        expect(
          op.requestBody !== undefined ||
            row.id.includes('.delete') ||
            /(rotate|ping|redeliver|drop|regression|test)/.test(row.id),
          k,
        ).toBe(true);
      }
      if (row.id === 'me') expect(op['x-guildwise-scope']).toBeNull();
      else expect(API_SCOPES).toContain(op['x-guildwise-scope']);
      expect(op.security).toEqual([{ orgApiKey: row.scope ? [row.scope] : [] }]);
    }
  });

  it('describes the key scheme and the event delivery with one payload schema per event type', () => {
    expect(doc.components.securitySchemes.orgApiKey).toMatchObject({ type: 'http', scheme: 'bearer' });
    expect(doc.security).toEqual([{ orgApiKey: [] }]);
    const branches = doc.components.schemas.Event.oneOf.map((b: any) => b.$ref.split('/').pop());
    expect(branches).toEqual(PUBLIC_EVENT_TYPES.map((t) => `Event.${t}`));
    for (const t of PUBLIC_EVENT_TYPES) {
      const s = doc.components.schemas[`Event.${t}`];
      expect(Object.keys(s.properties.data.properties ?? {}).sort()).toEqual(
        Object.keys(PUBLIC_EVENT_DATA[t].shape).sort(),
      );
      expect(() => PUBLIC_EVENT_DATA[t].parse(PUBLIC_EVENT_EXAMPLES[t].data)).not.toThrow();
    }
    expect(doc.webhooks.event.post.requestBody.content['application/json'].schema.$ref).toBe(
      '#/components/schemas/Event',
    );
    expect(documented().get('GET /api/v1/events/stream')['x-guildwise-event-schema'].$ref).toBe(
      '#/components/schemas/Event',
    );
  });

  it('shows the request shapes of the routes, with repoId on card creation', () => {
    const create = doc.components.schemas.CardsCreateRequest;
    expect(create.properties.repoId).toBeDefined();
    expect(create.required).toContain('title');
  });

  it('holds no real key, secret or token', () => {
    const text = stringifyOpenApi(doc);
    for (const m of text.matchAll(/(gwo_|gwk_|whsec_)[A-Za-z0-9_-]{8,}/g))
      expect(m[0], 'placeholder only').toMatch(/EXAMPLE|example|replace|\.\.\./);
  });
});
