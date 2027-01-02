import { RELAY_PATH_PREFIX } from '@aom/shared';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.ts';
import { HttpError } from '../errors.ts';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Unauthenticated machine endpoints that are called by the runner CLI, which sends no Origin. */
const EXEMPT_PREFIXES = [
  '/api/runner/pair',
  '/api/test/',
  // The agent API is authenticated by a Bearer key only and ignores session cookies, so there is nothing to forge.
  '/api/v1/',
  // Bearer device key only, no cookie: the Apple Watch Shortcut's answers.
  '/api/watch/v1/',
  // Bearer phone key only, no cookie: the Guildwise app on a phone.
  '/api/phone/v1/',
  // The mail provider's inbound webhook: no cookie, no Origin; the shared secret is the credential.
  '/api/inbound/mail/',
  // Incoming webhooks of automations (#14): no cookie, no Origin; the secret is the credential.
  '/api/hooks/',
  // The runner uploads a file an agent attached with its runner token (Bearer), no cookie and no Origin.
  '/api/runner/uploads/',
  // A document a shift filed (`aom doc file`), or a vault file being adopted: the same runner token.
  '/api/runner/document-uploads/',
  // The video render worker pushes a finished file with its worker token (Bearer), no cookie and no Origin.
  '/api/worker/video/',
  // The render job API (R16): a remote render worker with its own token (Bearer), no cookie and no Origin.
  '/api/render/jobs/',
  // Its image job part (generated cover backgrounds): the same worker token, no cookie and no Origin.
  '/api/render/image-jobs/',
  // Its composition job part (branded blog covers) and the composition uploads: the same worker token, no cookie.
  '/api/render/composition-jobs/',
  '/api/render/composition-uploads/',
];

const PUBLIC_FORMS_PREFIX = '/api/public/forms/';

/**
 * CSRF defence (docs/ARCHITECTURE.md section 18): strict Origin check on every non-GET request, and mutating
 * endpoints accept only application/json (blocks HTML form posts).
 */
/**
 * Development only: the server's own address. The web dev/preview proxy sends it as Origin when
 * API_PROXY_REWRITE_ORIGIN=true (a test environment on moved ports, whose AOM_PUBLIC_ORIGIN still names the default web
 * port). Never in production, and off when the port is ephemeral (0).
 */
const devOwnOrigins = (config: Config): string[] =>
  config.production || !config.port
    ? []
    : [`http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`];

/**
 * The origins the web app may call from: the public origin, the optional `AOM_EXTRA_ORIGINS`, and in development the
 * server's own address; compared exactly.
 */
export function originAllowed(config: Config, origin: string | undefined): boolean {
  if (origin === undefined || origin === '*' || origin === 'null') return false;
  return (
    origin === config.publicOrigin ||
    (config.extraOrigins ?? []).includes(origin) ||
    devOwnOrigins(config).includes(origin)
  );
}

export function checkOrigin(config: Config, req: FastifyRequest, extraExempt: readonly string[] = []): void {
  if (SAFE.has(req.method)) return;
  const path = req.url.split('?')[0] ?? '';
  if (!path.startsWith('/api/')) return;
  if (EXEMPT_PREFIXES.some((p) => path.startsWith(p)) || extraExempt.some((p) => path.startsWith(p))) return;
  // Public form routes (a path segment must follow the prefix): the Origin value is not compared, so a form works
  // from any address the server answers on. Safe because these routes read no cookie (the page sends
  // credentials: omit), JSON bodies and the x-upload-token header force a CORS preflight the server never allows,
  // and a non-browser client can forge Origin anyway. A request with no Origin header is still refused.
  if (
    path.startsWith(PUBLIC_FORMS_PREFIX) &&
    path.length > PUBLIC_FORMS_PREFIX.length &&
    req.headers.origin !== undefined
  )
    return;
  if (!originAllowed(config, req.headers.origin)) {
    throw new HttpError(403, 'bad_origin', 'Origin header missing or not allowed');
  }
}

/** Mail programs POST the one-click unsubscribe as a form (RFC 8058); it carries a signed token and changes nothing else. */
const isUnsubscribePost = (url: string): boolean => /^\/blog\/unsubscribe\//.test(url.split('?')[0] ?? '');

export function checkContentType(req: FastifyRequest, formPostPaths: ReadonlySet<string> = new Set()): void {
  if (SAFE.has(req.method)) return;
  if (isUnsubscribePost(req.url)) return;
  // The inbound relay carries any provider's body untouched (forms, JSON, bytes); the runner checks the signature.
  if (req.url.startsWith(RELAY_PATH_PREFIX) || req.url.split('?')[0] === RELAY_PATH_PREFIX.slice(0, -1))
    return;
  // SendGrid Inbound Parse posts multipart/form-data; the shared secret (checked before the body is read) is the credential.
  if ((req.url.split('?')[0] ?? '') === '/api/inbound/mail/sendgrid') return;
  // An extension's webhook may be a form post (its own signature is the credential).
  if (formPostPaths.has(req.url.split('?')[0] ?? '')) return;
  // A file upload is the raw body (the web app sends application/octet-stream), not JSON.
  const path = req.url.split('?')[0] ?? '';
  if (
    /^\/api\/cards\/[^/]+\/attachments$/.test(path) ||
    /^\/api\/uploads\/[^/]+\/files$/.test(path) ||
    path === '/api/documents/upload' ||
    /^\/api\/platform\/blog\/posts\/[^/]+\/images$/.test(path) ||
    path === '/api/forms/logos' ||
    /^\/api\/public\/forms\/[^/]+\/submissions\/[^/]+\/parts\/\d+$/.test(path) ||
    path.startsWith('/api/runner/uploads/') ||
    path.startsWith('/api/runner/document-uploads/') ||
    path.startsWith('/api/worker/video/') ||
    /^\/api\/render\/image-jobs\/[^/]+\/files\/[^/]+$/.test(path) ||
    /^\/api\/render\/composition-uploads\/[^/]+\/[^/]+$/.test(path)
  )
    return;
  const ct = req.headers['content-type'];
  const hasBody = req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0';
  const chunked = req.headers['transfer-encoding'] !== undefined;
  if ((ct !== undefined || hasBody || chunked) && !(ct ?? '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
}

export function checkWsOrigin(config: Config, origin: string | undefined): boolean {
  return originAllowed(config, origin);
}
