import { z } from 'zod';
import {
  PUBLIC_EVENT_DATA,
  PUBLIC_EVENT_EXAMPLES,
  PUBLIC_EVENT_TYPES,
  PublicActorSchema,
  PublicEventSchema,
  PublicSubjectSchema,
} from './events.ts';
import { NAMED_RESPONSE_SCHEMAS, PUBLIC_API_DOCS } from './openapi-docs.ts';
import { PUBLIC_API_OPERATIONS, type PublicApiOperation } from './operations.ts';
import { API_SCOPE_IMPLIES, API_SCOPES, type ApiScope } from './scopes.ts';
import { PUBLIC_WEBHOOK_MAX_ATTEMPTS } from './webhook-policy.ts';

/**
 * The OpenAPI 3.1 description of the scoped-key API (`/api/v1`). A pure function: it is given the routes the server
 * registered (with their zod request schemas) and returns the document; the server's test collects the routes, checks
 * the result against them and compares it with the committed `docs/api/openapi.json`.
 */

export const OPENAPI_PATH = 'docs/api/openapi.json';
export const API_PREFIX = '/api/v1';

export interface CollectedRoute {
  method: string;
  /** The full url as registered, `/api/v1/cards/:card` or `/api/v1/cards/{card}`. */
  url: string;
  schema?: { params?: unknown; querystring?: unknown; body?: unknown } | undefined;
}

type Json = Record<string, any>;
export type OpenApiDocument = Json;

export const pascal = (id: string): string =>
  id
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join('');

const braces = (url: string): string => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const isZod = (s: unknown): s is z.ZodType => !!s && typeof s === 'object' && '_zod' in (s as object);

const strip = (s: Json): Json => {
  const { $schema, $id, ...rest } = s;
  void $schema;
  void $id;
  return rest;
};

const IDEMPOTENCY_PATTERN = '^[A-Za-z0-9_.:-]{1,128}$';
const toRef = (id: string) => `#/components/schemas/${id}`;

function toJsonSchemas(
  entries: Array<[string, z.ZodType]>,
  io: 'input' | 'output',
  extra: Array<[string, z.ZodType]> = [],
): Json {
  const reg = z.registry<{ id: string }>();
  for (const [id, s] of [...extra, ...entries]) reg.add(s, { id });
  const out = z.toJSONSchema(reg, {
    target: 'draft-2020-12',
    io,
    unrepresentable: 'any',
    uri: toRef,
  }).schemas as Json;
  const res: Json = {};
  for (const [id] of [...extra, ...entries]) res[id] = strip(out[id]);
  return res;
}

const paramSchema = (s: z.ZodType): Json =>
  strip(z.toJSONSchema(s, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json);

const ERROR_EXAMPLES: Record<string, { code: string; message: string; details?: Json }> = {
  '400': { code: 'validation_error', message: 'title is required' },
  '401': { code: 'invalid_key', message: 'the key is not valid' },
  '403': {
    code: 'insufficient_scope',
    message: 'the key does not have the scope',
    details: { required: 'cards:write' },
  },
  '404': { code: 'card_not_found', message: 'no such card' },
  '409': { code: 'idempotency_in_progress', message: 'the first request with this key is still running' },
  '410': { code: 'replay_window_passed', message: 'that event is older than the replay window' },
  '422': { code: 'idempotency_key_reused', message: 'this Idempotency-Key was used for a different request' },
  '429': { code: 'rate_limited', message: 'too many requests' },
};
const ERROR_TEXT: Record<string, string> = {
  '400': 'The request is invalid: `validation_error`, `idempotency_key_required`, `passkey_not_accepted`.',
  '401': 'Missing or unusable key: `invalid_key`, `key_revoked`, `key_expired`.',
  '403':
    'The key may not do this: `insufficient_scope` (the key lacks the scope), `never_by_key` (the action is on the never-list, `details.reason` names why; refused for every key), `ip_not_allowed`.',
  '404': "No such resource, or it is outside the key's projects (`*_not_found`).",
  '409':
    '`idempotency_in_progress`: the first request with this `Idempotency-Key` is still running (`Retry-After: 1`).',
  '410': '`replay_window_passed`: the position is older than the 7-day replay window.',
  '422': '`idempotency_key_reused`: the `Idempotency-Key` was used before for a different request.',
  '429':
    'Rate limit reached (`rate_limited`) or too many open streams (`too_many_streams`). Wait for `Retry-After` seconds.',
};

const tagOf = (op: PublicApiOperation): string => {
  if (op.id.startsWith('ci.')) return 'ci';
  if (op.id.startsWith('deploy')) return 'deploys';
  if (op.id === 'board.get' || op.id.startsWith('cards.')) return 'cards';
  const seg = op.path.split('/')[3] ?? 'me';
  return seg === 'projects' ? 'projects' : seg;
};

const impliedBy = (scope: ApiScope): ApiScope[] =>
  API_SCOPES.filter((s) => s !== scope && API_SCOPE_IMPLIES[s].includes(scope));

export function buildOpenApiDocument(input: { routes: CollectedRoute[] }): OpenApiDocument {
  const routeOf = new Map<string, CollectedRoute>();
  for (const r of input.routes) routeOf.set(`${r.method.toUpperCase()} ${braces(r.url)}`, r);

  // The table is the only route list: every documented operation is a row, every docs entry names a row.
  const ops: PublicApiOperation[] = Object.values(PUBLIC_API_OPERATIONS);
  for (const id of Object.keys(PUBLIC_API_DOCS))
    if (!PUBLIC_API_OPERATIONS[id])
      throw new Error(`documentation entry ${id} has no row in PUBLIC_API_OPERATIONS`);
  const named = new Map<z.ZodType, string>(Object.entries(NAMED_RESPONSE_SCHEMAS).map(([id, s]) => [s, id]));

  // Components: DTOs first, so operations reference them instead of repeating them.
  const outputs: Array<[string, z.ZodType]> = [];
  const inputs: Array<[string, z.ZodType]> = [];
  const refOfResponse = new Map<string, string>();
  for (const op of ops) {
    const d = PUBLIC_API_DOCS[op.id];
    if (!d?.response) continue;
    const id = named.get(d.response) ?? `${pascal(op.id)}Response`;
    refOfResponse.set(op.id, id);
    if (!named.has(d.response)) outputs.push([id, d.response]);
  }
  const bodyRefOf = new Map<string, string>();
  for (const op of ops) {
    const route = routeOf.get(`${op.method} ${braces(op.path)}`);
    const body = route?.schema?.body;
    if (isZod(body)) {
      const id = `${pascal(op.id)}Request`;
      bodyRefOf.set(op.id, id);
      inputs.push([id, body]);
    }
  }

  const eventIds = PUBLIC_EVENT_TYPES.map((t) => [t, `Event.${t}`] as const);
  const eventSchemas: Array<[string, z.ZodType]> = eventIds.map(([t, id]) => [
    id,
    PublicEventSchema.extend({ type: z.literal(t), data: PUBLIC_EVENT_DATA[t] }),
  ]);

  const schemas: Json = {
    ...toJsonSchemas(
      [
        ...Object.entries(NAMED_RESPONSE_SCHEMAS),
        ...outputs,
        ['PublicActor', PublicActorSchema],
        ['PublicSubject', PublicSubjectSchema],
        ...eventSchemas,
      ],
      'output',
    ),
  };
  // One input registry per body: two operations may share a schema object.
  for (const [id, s] of inputs) Object.assign(schemas, toJsonSchemas([[id, s]], 'input'));
  for (const [t, id] of eventIds) schemas[id].examples = [PUBLIC_EVENT_EXAMPLES[t]];
  schemas.Event = {
    description: 'One event. `type` tells which `data` shape applies.',
    oneOf: eventIds.map(([, id]) => ({ $ref: toRef(id) })),
    discriminator: {
      propertyName: 'type',
      mapping: Object.fromEntries(eventIds.map(([t, id]) => [t, toRef(id)])),
    },
  };
  schemas.ErrorBody = {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: { code: { type: 'string' }, message: { type: 'string' }, details: { type: 'object' } },
      },
    },
  };

  const paths: Json = {};
  const tags = new Set<string>();
  for (const op of ops) {
    const doc = PUBLIC_API_DOCS[op.id];
    if (!doc) throw new Error(`no documentation entry for operation ${op.id}`);
    const route = routeOf.get(`${op.method} ${braces(op.path)}`);
    const rel = op.path.slice(API_PREFIX.length);
    const tag = doc.tag ?? tagOf(op);
    tags.add(tag);
    const write = op.rateClass === 'write';
    const params: Json[] = [];

    const pathNames = [...op.path.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);
    const pObj =
      route?.schema?.params && isZod(route.schema.params) ? paramSchema(route.schema.params) : null;
    for (const name of pathNames)
      params.push({
        name,
        in: 'path',
        required: true,
        schema: strip(pObj?.properties?.[name] ?? { type: 'string' }),
      });
    const qObj =
      route?.schema?.querystring && isZod(route.schema.querystring)
        ? paramSchema(route.schema.querystring)
        : null;
    for (const [name, sch] of Object.entries<Json>(qObj?.properties ?? {}))
      params.push({
        name,
        in: 'query',
        required: (qObj?.required ?? []).includes(name),
        ...(sch.description ? { description: sch.description } : {}),
        schema: sch,
      });
    if (write) params.push({ $ref: '#/components/parameters/IdempotencyKey' });

    const scopeLine = op.scope
      ? `Needs scope \`${op.scope}\`${
          impliedBy(op.scope).length
            ? ` (or ${impliedBy(op.scope)
                .map((s) => `\`${s}\``)
                .join(', ')}, which imply it)`
            : ''
        }.`
      : 'Any valid key.';
    const never = op.never
      ? ` Never-list: ${[
          op.never.forbiddenFields
            ? `fields ${Object.keys(op.never.forbiddenFields)
                .map((f) => `\`${f}\``)
                .join(', ')}`
            : '',
          op.never.targetCodes ? `targets ${op.never.targetCodes.map((c) => `\`${c}\``).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('; ')} are refused with 403 \`never_by_key\`.`
      : '';

    const success = String(doc.status ?? 200);
    const okHeaders: Json = {
      'RateLimit-Limit': { $ref: '#/components/headers/RateLimitLimit' },
      'RateLimit-Remaining': { $ref: '#/components/headers/RateLimitRemaining' },
    };
    if (write) okHeaders['Idempotent-Replayed'] = { $ref: '#/components/headers/IdempotentReplayed' };
    if (doc.location)
      okHeaders.Location = { description: 'The URL of the new resource.', schema: { type: 'string' } };
    const ref = refOfResponse.get(op.id);
    const isStream = op.id === 'events.stream';
    const ok: Json = {
      description: isStream ? 'A server-sent event stream.' : 'Success.',
      ...(Object.keys(okHeaders).length ? { headers: okHeaders } : {}),
      ...(isStream
        ? {
            content: {
              'text/event-stream': {
                schema: {
                  type: 'string',
                  description: 'Frames of `id`, `event` and `data` (an Event, as JSON).',
                },
              },
            },
          }
        : ref
          ? { content: { 'application/json': { schema: { $ref: toRef(ref) } } } }
          : {}),
    };

    const responses: Json = { [success]: ok };
    const errs = [
      '400',
      '401',
      '403',
      '404',
      ...(write ? ['409'] : []),
      '422',
      '429',
      ...(doc.errors
        ? Object.keys(doc.errors)
            .filter((c) => !['400', '429'].includes(c))
            .map(String)
        : []),
    ];
    for (const code of errs) responses[code] = { $ref: `#/components/responses/Error${code}` };

    const operation: Json = {
      operationId: op.id,
      tags: [tag],
      summary: doc.summary,
      description: [doc.description, scopeLine + never].filter(Boolean).join('\n\n'),
      security: [{ orgApiKey: op.scope ? [op.scope] : [] }],
      'x-guildwise-scope': op.scope,
      'x-guildwise-rate-class': op.rateClass,
      ...(op.scope ? { 'x-guildwise-implied-by': impliedBy(op.scope) } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(bodyRefOf.has(op.id)
        ? {
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: toRef(bodyRefOf.get(op.id)!) } } },
            },
          }
        : {}),
      responses,
    };
    if (isStream) operation['x-guildwise-event-schema'] = { $ref: toRef('Event') };
    paths[rel] ??= {};
    paths[rel][op.method.toLowerCase()] = operation;
  }

  const responsesComponent: Json = {};
  for (const [code, text] of Object.entries(ERROR_TEXT))
    responsesComponent[`Error${code}`] = {
      description: text,
      ...(code === '429'
        ? {
            headers: {
              'Retry-After': { schema: { type: 'integer' } },
              'RateLimit-Limit': { $ref: '#/components/headers/RateLimitLimit' },
              'RateLimit-Remaining': { $ref: '#/components/headers/RateLimitRemaining' },
            },
          }
        : code === '409'
          ? { headers: { 'Retry-After': { schema: { type: 'integer' } } } }
          : {}),
      content: {
        'application/json': {
          schema: { $ref: toRef('ErrorBody') },
          example: { error: ERROR_EXAMPLES[code] },
        },
      },
    };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Guildwise HQ API',
      version: '1',
      description:
        'The scoped-key API of Guildwise HQ. An organization API key, created by the Owner, acts as its own named operator with a fixed list of scopes. Actions on the never-list are refused for every key. See the user guide, section 4.34, for worked examples.',
    },
    servers: [{ url: 'https://{host}/api/v1', variables: { host: { default: 'guildwise.example.com' } } }],
    security: [{ orgApiKey: [] }],
    tags: [...tags].map((name) => ({ name })),
    paths,
    webhooks: {
      event: {
        post: {
          operationId: 'webhook.event',
          summary: 'A signed event delivery to your URL',
          description: `Each delivery is a POST with the headers \`x-guildwise-event\`, \`x-guildwise-event-id\` (the same on every try), \`x-guildwise-delivery\`, \`x-guildwise-timestamp\` (unix seconds) and \`x-guildwise-signature\` (\`sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with the subscription secret>\`; two values during a secret rotation). Answer 2xx to confirm. 410 switches the subscription off; other answers are retried, up to ${PUBLIC_WEBHOOK_MAX_ATTEMPTS} tries.`,
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: toRef('Event') } } },
          },
          responses: {
            '2XX': { description: 'Delivered.' },
            '410': { description: 'The subscription is switched off.' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        orgApiKey: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'gwo_...',
          description:
            'An organization API key, created by the Owner under Organization, API keys. Send it as `Authorization: Bearer <key>`. It acts as its own named operator, never as the owner. Scopes are fixed when the key is created.',
        },
      },
      parameters: {
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description:
            'Required on every write. The same key with the same request replays the stored response (`Idempotent-Replayed: true`). Except create and rotate-secret: their answer carries a secret, which is never stored, so a repeat with the same key runs again and returns a new subscription or secret.',
          schema: { type: 'string', pattern: IDEMPOTENCY_PATTERN },
        },
      },
      headers: {
        RateLimitLimit: {
          description:
            'The limit of the rate window nearest its limit for this rate class (the same window a 429 reports). Sent on every answer after the key check.',
          schema: { type: 'integer' },
        },
        RateLimitRemaining: {
          description: 'Requests left in that window, this one counted; 0 on a 429.',
          schema: { type: 'integer' },
        },
        IdempotentReplayed: {
          description: '`true` when the response is a replay of the first request.',
          schema: { type: 'string', enum: ['true'] },
        },
      },
      responses: responsesComponent,
      schemas,
    },
  };
}

/** The document as it is committed: two-space JSON and a final newline. */
export const stringifyOpenApi = (doc: OpenApiDocument): string => `${JSON.stringify(doc, null, 2)}\n`;

/** A small structural check of an OpenAPI 3.1 document (version, unique operation ids, resolvable `$ref`s, path parameters). */
export function validateOpenApiStructure(doc: OpenApiDocument): string[] {
  const errors: string[] = [];
  if (!/^3\.1\.\d+$/.test(String(doc.openapi)))
    errors.push(`openapi is ${String(doc.openapi)}, expected 3.1.x`);
  if (!doc.info?.title || !doc.info?.version) errors.push('info.title and info.version are required');
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith('#/')) return undefined;
    let cur: any = doc;
    for (const part of ref.slice(2).split('/')) cur = cur?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    return cur;
  };
  const walk = (v: unknown, at: string): void => {
    if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) walk(x, `${at}/${i}`);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === '$ref' && typeof x === 'string') {
          if (resolve(x) === undefined) errors.push(`${at}: unresolved $ref ${x}`);
        } else walk(x, `${at}/${k}`);
      }
    }
  };
  walk(doc, '');
  const ids = new Set<string>();
  for (const [path, item] of Object.entries<Json>(doc.paths ?? {})) {
    if (!path.startsWith('/')) errors.push(`path ${path} must start with /`);
    const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
    for (const [method, op] of Object.entries<Json>(item)) {
      if (!['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'].includes(method))
        errors.push(`${path}: unknown method ${method}`);
      const at = `${method.toUpperCase()} ${path}`;
      if (!op.operationId) errors.push(`${at}: operationId missing`);
      else if (ids.has(op.operationId)) errors.push(`${at}: duplicate operationId ${op.operationId}`);
      else ids.add(op.operationId);
      if (!op.responses || !Object.keys(op.responses).length) errors.push(`${at}: no responses`);
      const declared = (op.parameters ?? [])
        .map((p: Json) => (p.$ref ? resolve(p.$ref) : p) as Json)
        .filter((p: Json) => p?.in === 'path')
        .map((p: Json) => p.name);
      for (const n of inPath)
        if (!declared.includes(n)) errors.push(`${at}: path parameter ${n} is not declared`);
      for (const n of declared)
        if (!inPath.includes(n)) errors.push(`${at}: declared path parameter ${n} is not in the path`);
      for (const s of Object.keys(op.security?.[0] ?? {}))
        if (!doc.components?.securitySchemes?.[s]) errors.push(`${at}: unknown security scheme ${s}`);
    }
  }
  return errors;
}
