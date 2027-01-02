import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import {
  containsPlaintextKey,
  isLoopbackHost,
  RUNNER_SUBPROTOCOL,
  STORAGE_DELETE_CAPABILITY,
  STORAGE_READ_CAPABILITY,
  type StorageKind,
} from '@aom/shared';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import {
  ANALYTICS_HEADER,
  GA_CONNECT_IMG_SRC,
  GA_SCRIPT_SRC,
  publicAnalyticsId,
  withAnalyticsTag,
} from './analytics/public-analytics.ts';
import { analyticsRoutes } from './analytics/script.ts';
import type { AnthropicLike } from './assistant/service.ts';
import { checkContentType, checkOrigin } from './auth/origin-check.ts';
import { lookupSession, SESSION_COOKIE } from './auth/sessions.ts';
import { createSocialClient, type SocialClient } from './blog/social-client.ts';
import { BrowserGateway } from './browser-gateway/gateway.ts';
import { registerCeoReviewHook } from './ceo/review.ts';
import { createRoutingInterceptor } from './ceo/routing.ts';
import { SignalSweep } from './ceo/signals.ts';
import { registerCeoWakes } from './ceo/wakes.ts';
import { ChatRelay } from './chat/relay.ts';
import { type Clock, createClock } from './clock.ts';
import { createGithubApi } from './cloud/github.ts';
import { realSshConnector } from './cloud/ssh.ts';
import { createBacklogLinkReactor } from './commands/backlog-links.ts';
import { registerBudgetHook } from './commands/budgets.ts';
import { registerDecisionHook } from './commands/decisions.ts';
import { registerDefinitionHook } from './commands/designer.ts';
import { registerDevopsMembershipHook } from './commands/devops.ts';
import { createDevopsClosedReactor } from './commands/devops-closed.ts';
import { registerDevopsQuestionHook } from './commands/devops-routing.ts';
import { createFormsOfflineService } from './commands/forms-offline.ts';
import { registerProviderCapHook } from './commands/org-provider-keys.ts';
import { registerPackReviewWaitHook } from './commands/pack-review-wait.ts';
import { recordWriteOutcome } from './commands/storage-connections.ts';
import { registerTasteHook } from './commands/taste.ts';
import type { Config } from './config.ts';
import type { Ctx } from './context.ts';
import { CopyAccess } from './copy-address/access.ts';
import { CopyAddresses } from './copy-address/addresses.ts';
import { CopyDialHub } from './copy-address/dial-hub.ts';
import { createCostStampInterceptor } from './costs/stamp.ts';
import { createPool } from './db/pool.ts';
import { one, rows } from './db/sql.ts';
import { CiSourceReadHub } from './delivery/ci-import.ts';
import { CiLogHub } from './delivery/ci-log.ts';
import { CommitProbeHub } from './delivery/commit-probe.ts';
import { createDeskChoicesInterceptor } from './desk/choices-guard.ts';
import { createDecisionDeviceInterceptor, deviceHint, withDecisionDevice } from './desk/decision-device.ts';
import { LogRing } from './diagnostics/log-ring.ts';
import { Dispatcher } from './dispatcher/dispatcher.ts';
import { Reaper } from './dispatcher/reaper.ts';
import { HttpError } from './errors.ts';
import { Notifier } from './eventstore/notifier.ts';
import { PgEventStore } from './eventstore/pg-event-store.ts';
import { ConcurrencyError } from './eventstore/types.ts';
import { createExtensionHost, type ServerExtension } from './extension.ts';
import { formSubmissionRoutes } from './form-submissions/routes.ts';
import { registerHrHook } from './hr/hr.ts';
import { journeyHookRoutes } from './journeys/hooks/route.ts';
import { createMailer, type Mailer, type MailTransport } from './mail/mailer.ts';
import { withSimulationPrefix } from './mail/simulation.ts';
import { registerMediaProxy } from './media-proxy.ts';
import { createOrgStatusInterceptor } from './orgs/guard.ts';
import { reportServerError } from './platform-team/detectors.ts';
import { buildProjectors } from './projections/index.ts';
import { publicFormRoutes } from './public-forms/routes.ts';
import { startPendingAnswerWorker } from './push/direct-answers.ts';
import { registerPushNotifier } from './push/notifier.ts';
import { adminRoutes } from './routes/admin.ts';
import { agentUxRoutes } from './routes/agent-ux.ts';
import { agentRoutes } from './routes/agents.ts';
import { aiCapacityRoutes } from './routes/ai-capacity.ts';
import { appDraftRoutes } from './routes/app-drafts.ts';
import { approvalRoutes } from './routes/approval.ts';
import { assistantRoutes } from './routes/assistant.ts';
import { authRoutes } from './routes/auth.ts';
import { backlogRoutes } from './routes/backlog.ts';
import { blogApiRoutes } from './routes/blog-api.ts';
import { blogPlatformRoutes } from './routes/blog-platform.ts';
import { blogPublicRoutes } from './routes/blog-public.ts';
import { boardRoutes } from './routes/board.ts';
import { bootstrapRoutes } from './routes/bootstrap.ts';
import { briefPlaybookRoutes } from './routes/brief-playbooks.ts';
import { capabilityRoutes } from './routes/capabilities.ts';
import { cardAttachmentRoutes } from './routes/card-attachments.ts';
import { cardRoutes } from './routes/cards.ts';
import { catalogueRoutes } from './routes/catalogue.ts';
import { ceoRoutes } from './routes/ceo.ts';
import { chatRoutes } from './routes/chats.ts';
import { cloudRoutes } from './routes/cloud.ts';
import { commitAsRoutes } from './routes/commit-as.ts';
import { consultationRoutes } from './routes/consultations.ts';
import { copyAddressRoutes } from './routes/copy-addresses.ts';
import { costRoutes } from './routes/costs.ts';
import { crewRoutes } from './routes/crews.ts';
import { delegationRoutes } from './routes/delegation.ts';
import { deliveryRoutes } from './routes/delivery.ts';
import { designerRoutes } from './routes/designer.ts';
import { deskRoutes } from './routes/desk.ts';
import { deviceRoutes } from './routes/devices.ts';
import { devopsRoutes } from './routes/devops.ts';
import { devopsAuditRoutes } from './routes/devops-audit.ts';
import { digestRoutes } from './routes/digests.ts';
import { discoveryRoutes } from './routes/discovery.ts';
import { documentRoutes } from './routes/documents.ts';
import { formRoutes } from './routes/forms.ts';
import { formsOfflineRoutes } from './routes/forms-offline.ts';
import { gameFileRoutes } from './routes/game-files.ts';
import { gameUploadRoutes } from './routes/game-uploads.ts';
import { governanceRoutes } from './routes/governance.ts';
import { graphRoutes } from './routes/graph.ts';
import { healthRoutes } from './routes/health.ts';
import { homeRoutes } from './routes/home.ts';
import { hookRoutes } from './routes/hooks.ts';
import { hrRoutes } from './routes/hr.ts';
import { inboundRoutes } from './routes/inbound.ts';
import { industryBundleRoutes } from './routes/industry-bundles.ts';
import { installerRoutes } from './routes/installer.ts';
import { intakeBatchRoutes } from './routes/intake-batches.ts';
import { intakeRoutes } from './routes/intakes.ts';
import { integrationRoutes } from './routes/integrations.ts';
import { interestRoutes } from './routes/interests.ts';
import { invitationRoutes } from './routes/invitations.ts';
import { journeyWaitRoutes } from './routes/journey-waits.ts';
import { journeyRoutes } from './routes/journeys.ts';
import { ledgerRoutes } from './routes/ledger.ts';
import { orgAppRoutes } from './routes/org-apps.ts';
import { orgChartRoutes } from './routes/org-chart.ts';
import { orgProviderRoutes } from './routes/org-providers.ts';
import { orgRoutes } from './routes/orgs.ts';
import { outboundRoutes } from './routes/outbound.ts';
import { ownershipTransferRoutes } from './routes/ownership-transfer.ts';
import { packRoutes } from './routes/packs.ts';
import { passkeyRoutes } from './routes/passkeys.ts';
import { phaseRoutes } from './routes/phases.ts';
import { phoneRoutes } from './routes/phone.ts';
import { platformRoutes } from './routes/platform.ts';
import { platformSettingsRoutes } from './routes/platform-settings.ts';
import { platformTeamRoutes } from './routes/platform-team.ts';
import { playbookRoutes } from './routes/playbooks.ts';
import { prReplayRoutes } from './routes/pr-replays.ts';
import { projectPlanRoutes } from './routes/project-plan.ts';
import { projectWorkflowRoutes } from './routes/project-workflows.ts';
import { projectRoutes } from './routes/projects.ts';
import { providerRoutes } from './routes/providers.ts';
import { orgApiKeyRoutes, publicApiRoutes } from './routes/public-api.ts';
import { publicApiAdaRoutes } from './routes/public-api-ada.ts';
import { orgWebhookRoutes } from './routes/public-api-events.ts';
import { guardApiV1Writes } from './routes/public-api-guard.ts';
import { publicApiRunRoutes } from './routes/public-api-runs.ts';
import { publicFormAdminRoutes } from './routes/public-forms-admin.ts';
import { pushRoutes } from './routes/push.ts';
import { qaRoutes } from './routes/qa.ts';
import { relayIntegrationRoutes } from './routes/relay-integrations.ts';
import { releaseDocsPrepRoutes } from './routes/release-docs-prep.ts';
import { releaseSigningRoutes } from './routes/release-signing.ts';
import { renderJobRoutes } from './routes/render-jobs.ts';
import { repoInspectionRoutes } from './routes/repo-inspections.ts';
import { reportingRoutes } from './routes/reporting.ts';
import { researchRoutes } from './routes/research.ts';
import { runRoutes } from './routes/runs.ts';
import { scheduleRoutes } from './routes/schedules.ts';
import { securityRoutes } from './routes/security.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { setupChecklistRoutes } from './routes/setup-checklist.ts';
import { sharingRoutes } from './routes/sharing.ts';
import { shiftRoutes } from './routes/shifts.ts';
import { storageRoutes } from './routes/storage.ts';
import { testingRoutes } from './routes/testing.ts';
import { threadRoutes } from './routes/threads.ts';
import { tiktokPlatformRoutes } from './routes/tiktok-platform.ts';
import { toolRoutes } from './routes/tools.ts';
import { twoFactorRecoveryRoutes } from './routes/two-factor-recovery.ts';
import { vaultRoutes } from './routes/vaults.ts';
import { videoPlatformRoutes } from './routes/video-platform.ts';
import { watchRoutes } from './routes/watch.ts';
import { workstationServingRoutes } from './routes/workstation-serving.ts';
import { workstationRoutes } from './routes/workstations.ts';
import { RunnerGateway } from './runner-gateway/gateway.ts';
import { RunnerRegistry } from './runner-gateway/registry.ts';
import { Scheduler } from './scheduler/scheduler.ts';
import { BoardService } from './sessions/board.ts';
import { DiscoveryService } from './sessions/discovery.ts';
import { SessionTurns } from './sessions/turns.ts';
import { SimulationHostImpl } from './simulation/host.ts';
import { DirectUploads } from './storage-relay/direct.ts';
import { StorageRelay } from './storage-relay/hub.ts';
import { StorageReadRelay } from './storage-relay/read.ts';
import { describeTrustProxy, fastifyTrustProxy, trustProxyWarning } from './trust-proxy.ts';
import { createVideoDestinationClient, type VideoDestinationClient } from './video/destinations.ts';
import { videoMediaRoutes } from './video/media-url.ts';
import { videoPushRoutes } from './video/push.ts';
import { createYouTubeClient, type YouTubeClient } from './video/youtube.ts';
import { RelayHub } from './webhook-relay/hub.ts';
import { relayPublicRoutes } from './webhook-relay/route.ts';

export interface BuildOptions {
  /** Start dispatcher/reaper timers (production). Tests drive them explicitly. */
  background?: boolean;
  /** Runs once the app is built and before the background services start (boot steps such as the signed-runner sweep). */
  beforeBackground?: (ctx: Ctx) => Promise<void>;
  mailer?: Mailer;
  /** The SMTP transport of the real mailer (tests capture the built message); ignored when `mailer` is set. */
  mailTransport?: MailTransport;
  /** The Anthropic client of the landing-page assistant (tests pass a fake; default: the real SDK when a key is set). */
  assistantClient?: AnthropicLike | null;
  /** Facebook and LinkedIn; tests pass a fake, nothing else reaches those networks. */
  social?: SocialClient;
  /** YouTube; tests pass a fake. */
  youtube?: YouTubeClient;
  /** Video destinations (Reels, X, LinkedIn, Bluesky, TikTok); tests pass a fake. */
  videoDestinations?: VideoDestinationClient;
  /** Server extensions (billing, support, ...): none for a self-hosted server. See extension.ts. */
  extensions?: ServerExtension[];
  clock?: Clock;
  /** Fastify logger: `false` silences it. Defaults to config.logLevel. */
  logger?: boolean;
  /** Where the logger writes (tests capture it to check that no relayed content is logged). Default: stdout. */
  logStream?: { write(line: string): void };
}

export interface AomApp extends FastifyInstance {
  ctx: Ctx;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: Ctx;
  }
}

/** Which built page `/` serves: the landing page when nobody has a session cookie (and the build has one), else the app. */
/**
 * The page `/` serves: the app for a visitor whose session cookie is still valid, the landing page for everyone else
 * (no cookie, or a stale one left after a sign-out elsewhere, a password reset or an expiry).
 */
export function landingFor(
  cookies: Record<string, string | undefined>,
  root: string,
  sessionValid = !!cookies[SESSION_COOKIE],
): 'landing.html' | 'index.html' {
  return !(cookies[SESSION_COOKIE] && sessionValid) && existsSync(join(root, 'landing.html'))
    ? 'landing.html'
    : 'index.html';
}

function webDistDir(config: Config): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    config.webDist,
    join(here, '../../web/dist'),
    join(here, '../web/dist'),
    join(here, 'web'),
  ].filter((x): x is string => !!x);
  return candidates.find((c) => existsSync(join(c, 'index.html'))) ?? null;
}

/**
 * `/m/desk/<token>` and `/m/desk/undo/<token>` as they appear in a path, or percent-encoded (at any depth) inside a
 * `next=` parameter. The fixed routes `undo` and `not-now` without a token stay readable.
 */
const DESK_LINK_TOKEN =
  /((?:\/|%(?:25)*2F)m(?:\/|%(?:25)*2F)desk(?:\/|%(?:25)*2F)(?:undo(?:\/|%(?:25)*2F))?)(?!(?:undo|not-now)(?:[/?#&\s]|%(?:25)*2F|$))(?:[A-Za-z0-9_\-.~]|%(?!(?:25)*2F)[0-9A-Fa-f]{2})+/gi;

/**
 * An invitation link inside a `next=` value, its `/` literal or percent-encoded (at any depth) in any mix: the token, up
 * to the next literal or encoded `/ ? # &`.
 */
const INVITATION_IN_NEXT =
  /((?:\/|%(?:25)*2F)(?:api(?:\/|%(?:25)*2F)invitations|invite)(?:\/|%(?:25)*2F))(?:[^%/?#&\s]|%(?!(?:25)*(?:2F|3F|23|26))[0-9A-Fa-f]{2})+/gi;

/** A key letter as it is or percent-encoded once or twice, either case: `t` -> `(?:t|%(?:25)?[57]4)`. */
const keyLetter = (c: string): string => {
  const hex = c.charCodeAt(0).toString(16).toUpperCase();
  return `(?:${c}|%(?:25)?[${Number(hex[0]) - 2}${hex[0]}]${hex[1]})`;
};
const keyWord = (w: string): string => [...w].map(keyLetter).join('');
const KEY_SEP = '(?:[_-]|%(?:25)?(?:5F|2D))?';

/**
 * The separator, key and `=` of a query secret (`token`, `invite`, `code`, `pairing_code`, and the render job API's
 * `sig` and `exp`, R16), each letter, the `_`/`-`, the `?`/`&` and the `=` as they are or percent-encoded once or twice
 * (a link nested in a `next=`). deploy/Caddyfile holds the same text in its `request>uri` filter.
 */
export const QUERY_SECRET_KEY = `((?:[?&]|%(?:25)?(?:3F|26))(?:${keyWord('token')}|${keyWord('invite')}|(?:${keyWord('pairing')}${KEY_SEP})?${keyWord('code')}|${keyWord('sig')}|${keyWord('exp')})(?:=|%(?:25)?3D))`;
const QUERY_SECRET = new RegExp(`${QUERY_SECRET_KEY}[^&#\\s]*`, 'gi');

/**
 * Secrets that travel in URLs: invitation tokens (`/api/invitations/<t>`, `/invite/<t>`, also percent-encoded inside a
 * `next=`), pairing codes, the one-time desk links of push notifications (`/api/m/desk/<t>`, `/api/m/desk/<t>/apply`,
 * `/m/desk/<t>`, also inside a login `next=`) and their undo links (`/api/m/desk/undo/<t>`), and the secret of a
 * journey hook called in the path form (`/api/hooks/<id>/<secret>`). Password-reset and email verification links
 * (`/api/auth/password-reset/<t>`, `/reset-password/<t>`, `/verify-email/<t>`, R13) too.
 * Query secrets are also found with letters of the key, its `_`/`-`, or the `?`, `&`, `=` percent-encoded (a link nested
 * in a `next=`); an invitation link in a `next=` with its `/` encoded in any mix.
 */
export function redactUrl(url: string): string {
  return (
    url
      .replace(/(\/relay\/in\/)[^\s]*/gi, '$1[redacted]')
      .replace(/(\/hooks\/in\/)[^\s]*/gi, '$1[redacted]')
      // a published form's public id is a capability to an organization's form
      .replace(/(\/f\/)[^/?#\s]+/gi, '$1[redacted]')
      .replace(/(\/api\/public\/forms\/)[^/?#\s]+/gi, '$1[redacted]')
      .replace(DESK_LINK_TOKEN, '$1[redacted]')
      .replace(/(\/(?:api\/invitations|invite)\/)[^/?#\s]+/gi, '$1[redacted]')
      .replace(INVITATION_IN_NEXT, '$1[redacted]')
      // reset and verification links (R13): the token segment, not the fixed `request`/`confirm` endpoints
      .replace(
        /(\/api\/auth\/password-reset\/)(?!(?:request|confirm)(?:[/?#\s]|$))[^/?#\s]+/gi,
        '$1[redacted]',
      )
      .replace(/(\/(?:reset-password|verify-email)\/)[^/?#\s]+/gi, '$1[redacted]')
      // the terminal installer's short-lived session token (the desktop app's `/install/app/<file>` holds none)
      .replace(/(\/install\/)(?!app\/)[^/?#\s]+/gi, '$1[redacted]')
      // token, invite and pairing codes, and the render job API's signature and expiry (R16)
      .replace(QUERY_SECRET, '$1[redacted]')
      // a journey hook called as `/api/hooks/<id>/<secret>`: keep the id, hide the secret
      .replace(/(\/api\/hooks\/[^/?#\s]+\/)[^/?#\s]+/gi, '$1[redacted]')
  );
}

/** pino `req` serializer: the default one with the URL redacted. */
export const requestLogSerializer = (req: {
  method?: string;
  url?: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
}) => ({
  method: req.method,
  url: redactUrl(req.url ?? ''),
  host: req.hostname,
  remoteAddress: req.ip,
  remotePort: req.socket?.remotePort,
});

/** The HSTS value for a real https domain: one year, subdomains included. */
export const HSTS_ONE_YEAR = 'max-age=31536000; includeSubDomains';

/**
 * The Strict-Transport-Security value for a public origin, or undefined for none. A plain-http origin gets none (a dev
 * server must not pin browsers to https). This machine (localhost, *.localhost, 127/8, ::1) gets `max-age=0`: HSTS covers
 * every port of the host, so a one-year rule would force every other local http page (other apps, the runner's local
 * pages) to https; `max-age=0` also clears a rule a browser stored earlier. Every other https origin, and one that cannot
 * be parsed, keeps the one-year rule (never weaker). Pure.
 */
export function strictTransportSecurity(publicOrigin: string): string | undefined {
  if (!publicOrigin.startsWith('https://')) return undefined;
  let host: string;
  try {
    host = new URL(publicOrigin).hostname;
  } catch {
    return HSTS_ONE_YEAR;
  }
  return isLoopbackHost(host) ? 'max-age=0' : HSTS_ONE_YEAR;
}

/**
 * CSP for the built web app: Vite emits only same-origin module scripts and CSS files, React sets inline style
 * attributes (hence `style-src 'unsafe-inline'`, no inline scripts), the browser talks to `/api` and `/api/ws` of the
 * same origin. Everything else (objects, framing, foreign forms, base tag) is shut.
 */
export function contentSecurityPolicy(
  config: { publicOrigin: string; secureCookies: boolean },
  formActions: string[] = [],
  opts: { analytics?: boolean } = {},
): string {
  let ws = '';
  try {
    const u = new URL(config.publicOrigin);
    ws = `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`;
  } catch {
    // an unparsable origin falls back to 'self' only
  }
  // A public page with the analytics tag (only ever that response) may load gtag.js and send its hits.
  const gaScript = opts.analytics ? ` ${GA_SCRIPT_SRC.join(' ')}` : '';
  const gaHits = opts.analytics ? ` ${GA_CONNECT_IMG_SRC.join(' ')}` : '';
  return [
    "default-src 'self'",
    `script-src 'self'${gaScript}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data:${gaHits}`,
    "font-src 'self'",
    `connect-src 'self'${ws ? ` ${ws}` : ''}${gaHits}`,
    "object-src 'none'",
    "base-uri 'self'",
    // extensions may post forms to a hosted page (a payment gateway)
    `form-action 'self'${formActions.length ? ` ${formActions.join(' ')}` : ''}`,
    "frame-ancestors 'none'",
    ...(config.secureCookies ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** Field names whose value is a secret wherever they appear in a logged object (top level or one level down, R13). */
const SECRET_LOG_FIELDS = [
  'password',
  'passwordHash',
  'token',
  'secret',
  'apiKey',
  'refreshToken',
  'accessToken',
  'secretEnc',
  'privateKey',
  'databaseUrl',
  'smtpUrl',
  'secretKey',
  'twoFactorKey',
  // the config's other credentials
  'anthropicApiKey',
  'linkedinClientSecret',
  'youtubeClientSecret',
  'tiktokClientSecret',
  'videoWorkerToken',
];

/** pino `redact` options: a sealed envelope of the Integrations page never reaches a log line, whatever object holds it. */
export const LOG_REDACT = {
  paths: [
    'req.body.envelope',
    '*.envelope',
    // Automated apps: one sealed envelope per workstation share (`*.envelope` covers one level only).
    'req.body.shares[*].envelope',
    '*.shares[*].envelope',
    'body.envelope',
    'payload.envelope',
    'err.body.envelope',
    // Answers of a public form are never logged, whatever object holds them.
    'req.body.answers',
    '*.answers',
    'body.answers',
    '*.website',
    // The address a client leaves when the firm's runner is offline: never in a log line.
    '*.email',
    'req.body.email',
    '*.x-form-link',
    '*.x-upload-token',
    '*.grant',
    '*.uploadUrl',
    // The text of an automation's result for the runner channels never reaches a log line.
    '*.whatsapp.text',
    '*.sheet.row',
    'payload.whatsapp.text',
    'payload.sheet.row',
    // R13: secrets never reach a log line. Explicit paths, because `*` matches one level only. Not `*.code`: it would
    // hide `err.code`.
    'req.body.password',
    'req.body.current',
    'req.body.new',
    'req.body.code',
    'req.body.token',
    // a desktop download link's one-time token (`gwpl_…`)
    'req.body.linkToken',
    '*.linkToken',
    'body.linkToken',
    'req.body.secret',
    'req.body.apiKey',
    'req.headers.authorization',
    'req.headers.cookie',
    ...SECRET_LOG_FIELDS.flatMap((f) => [f, `*.${f}`]),
    // a logged config object: its nested secrets, and the environment (also non-enumerable)
    'config.inbound.secret',
    'config.push.privateKey',
    'config.env',
  ],
  censor: '[redacted]',
};

export async function createApp(config: Config, opts: BuildOptions = {}): Promise<AomApp> {
  const logRing = new LogRing();
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: config.logLevel,
            serializers: { req: requestLogSerializer },
            // Second line of defence: sealed envelopes of the Integrations page must never reach a log line.
            redact: LOG_REDACT,
            stream: logRing.tee(opts.logStream ?? process.stdout),
          },
    trustProxy: fastifyTrustProxy(config.trustProxy),
    bodyLimit: 2 * 1024 * 1024,
  }) as unknown as AomApp;
  const trustWarning = trustProxyWarning(config.trustProxy);
  if (trustWarning) app.log.warn(trustWarning);
  else app.log.info({ trustProxy: describeTrustProxy(config.trustProxy) }, 'trusted proxy');
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const clock = opts.clock ?? createClock();
  const pool = createPool(config.databaseUrl, undefined, (err) =>
    app.log.error({ err }, 'postgres idle connection error'),
  );
  const store = new PgEventStore(pool, buildProjectors(), clock);
  const notifier = new Notifier(
    config.databaseUrl,
    store,
    (err) => app.log.error({ err }, 'notifier error'),
    undefined,
    {
      onStatus: (status) =>
        status === 'lost'
          ? app.log.warn('notifier lost its LISTEN connection; polling until it reconnects')
          : app.log.info('notifier LISTEN connection restored'),
    },
  );
  const mailer = withSimulationPrefix(
    opts.mailer ??
      createMailer(config.smtpUrl, config.mailFrom, {
        supportFrom: config.supportFrom,
        log: app.log,
        ...(opts.mailTransport ? { transport: opts.mailTransport } : {}),
      }),
    pool,
  );
  const ctx: Ctx = {
    config,
    clock,
    pool,
    store,
    notifier,
    mailer,
    social: opts.social ?? createSocialClient(),
    youtube: opts.youtube ?? createYouTubeClient(),
    videoDestinations: opts.videoDestinations ?? createVideoDestinationClient(),
    ext: createExtensionHost(opts.extensions),
    log: app.log,
    logRing,
    services: {} as Ctx['services'],
  };
  store.extraSaved = ctx.ext.list.flatMap((e) => e.preservedTables ?? []);
  const rawBodyPaths = new Set(ctx.ext.list.flatMap((e) => e.rawBodyPaths ?? []));
  const originExempt = ctx.ext.list.flatMap((e) => e.originExemptPrefixes ?? []);
  const formPostPaths = new Set(ctx.ext.list.flatMap((e) => e.formPostPaths ?? []));
  store.intercept(createRoutingInterceptor(ctx));
  // Suspended and cancelled organizations are read-only for their users, whichever route a write came through.
  store.intercept(createOrgStatusInterceptor(ctx));
  // Prices are stamped on shift events when they are appended, so a price-table change never reprices history on rebuild.
  store.intercept(createCostStampInterceptor());
  // The coarse device a person decided a Desk item on (never the user-agent or address).
  store.intercept(createDecisionDeviceInterceptor());
  // A new Desk item that asks the owner something has complete choices and one recommended (never on a rebuild).
  store.intercept(createDeskChoicesInterceptor());
  // Backlog items linked to a card drop when it finishes (and are unlinked when it is cancelled), whichever path ended it.
  store.react(createBacklogLinkReactor(ctx));
  store.react(createDevopsClosedReactor(ctx));
  app.decorate('ctx', ctx);
  app.decorateRequest('auth', null);

  // ---- error mapping: {error:{code,message,details?}}
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) {
      return reply
        .code(err.status)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const issues = (err.validation as Array<{ instancePath?: string; message?: string }>)
        .slice(0, 5)
        .map(
          (v) => `${(v.instancePath ?? '').replace(/^\//, '').replaceAll('/', '.') || 'body'}: ${v.message}`,
        )
        .join('; ');
      return reply.code(400).send({
        error: {
          code: 'validation_error',
          message: issues ? `request validation failed: ${issues}` : 'request validation failed',
          details: err.validation,
        },
      });
    }
    if (err instanceof ConcurrencyError) {
      return reply.code(409).send({ error: { code: 'concurrency_conflict', message: err.message } });
    }
    const status =
      typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500
        ? err.statusCode
        : 500;
    if (status === 500) {
      app.log.error({ err }, 'unhandled error');
      // Platform team bug intake: a 5xx is a bug report (sanitised, deduped by route and error signature).
      reportServerError(ctx, req, err);
      return reply.code(500).send({ error: { code: 'internal_error', message: 'internal server error' } });
    }
    const code = status === 429 ? 'rate_limited' : status === 415 ? 'unsupported_media_type' : 'bad_request';
    return reply.code(status).send({ error: { code, message: err.message } });
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && config.serveWeb && webDistDir(config)) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'not_found', message: 'not found' } });
  });

  // JSON bodies: tolerate an empty body (clients that always send the header).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    // A webhook signs the raw body: an extension asks to keep it (only for its own routes).
    if (rawBodyPaths.has(req.url.split('?')[0] ?? ''))
      (req as unknown as { rawBody?: string }).rawBody = body as string;
    if (body === '' || body === undefined) return done(null, undefined);
    // A broken client that posts an app's private key in the clear: refused before it is parsed, logged or echoed.
    if (req.url.startsWith('/api/org/apps') && containsPlaintextKey(body as string))
      return done(
        new HttpError(
          400,
          'plaintext_key_refused',
          'the private key must be encrypted in the browser, never sent',
        ),
        undefined,
      );
    try {
      done(null, JSON.parse(body as string));
    } catch {
      const e = new Error('invalid JSON body') as Error & { statusCode: number };
      e.statusCode = 400;
      done(e, undefined);
    }
  });

  // Form posts stay raw strings: the one-click unsubscribe of the weekly digest (RFC 8058, mail programs) and an extension's
  // gateway notification (its signature is checked over the fields in the order received). Nothing else reads forms.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
    done(null, body),
  );

  // Before any route plugin: every /api/v1 write must come through registerWrite (or a frozen allow-list).
  guardApiV1Writes(app);
  await app.register(cookie);
  if (config.rateLimit) await app.register(rateLimit, { global: false, hook: 'preHandler' });

  // Each request runs with its coarse device class, so the Desk decisions it makes record where they were made.
  app.addHook('onRequest', (req, _reply, done) => withDecisionDevice(deviceHint(req.headers), done));
  app.addHook('onRequest', async (req) => {
    checkOrigin(config, req, originExempt);
    checkContentType(req, formPostPaths);
  });
  const formActions = ctx.ext.list.flatMap((e) => e.cspFormActions ?? []);
  const csp = contentSecurityPolicy(config, formActions);
  const cspAnalytics = contentSecurityPolicy(config, formActions, { analytics: true });
  const hsts = strictTransportSecurity(config.publicOrigin);
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    // An attachment sets its own, stricter policy (sandboxed: no script ever runs from an uploaded file).
    // A public page with a privacy-enhanced YouTube embed (blog article, release) may frame youtube-nocookie.com, nothing else.
    // A public page with the analytics tag sets a flag (never sources): it gets the fixed Google sources on a 200 or a
    // 304 only. Both internal headers are always removed, whatever else happens.
    const analytics = reply.getHeader(ANALYTICS_HEADER) !== undefined;
    if (analytics) reply.removeHeader(ANALYTICS_HEADER);
    const frame = reply.getHeader('x-aom-frame-src');
    if (frame !== undefined) reply.removeHeader('x-aom-frame-src');
    if (!reply.hasHeader('content-security-policy')) {
      const base = analytics && (reply.statusCode === 200 || reply.statusCode === 304) ? cspAnalytics : csp;
      reply.header(
        'content-security-policy',
        frame !== undefined ? `${base}; frame-src ${String(frame)}` : base,
      );
    }
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
    // HSTS only where the public origin is https (a plain-http dev server must not pin browsers to https); max-age=0 on
    // this machine, where a rule would pin every other localhost port too (strictTransportSecurity).
    if (hsts) reply.header('strict-transport-security', hsts);
    return payload;
  });

  app.get('/api/health', async (_req, reply) => {
    try {
      await rows(pool, 'SELECT 1');
      return { ok: true, db: true };
    } catch {
      return reply.code(503).send({ ok: false, db: false });
    }
  });

  await app.register(authRoutes(ctx));
  await app.register(invitationRoutes(ctx));
  await app.register(adminRoutes(ctx));
  await app.register(orgRoutes(ctx));
  await app.register(platformRoutes(ctx));
  await app.register(platformSettingsRoutes(ctx));
  await app.register(aiCapacityRoutes(ctx));
  await app.register(securityRoutes(ctx));
  await app.register(platformTeamRoutes(ctx));
  await app.register(twoFactorRecoveryRoutes(ctx));
  await app.register(ownershipTransferRoutes(ctx));
  await app.register(devopsAuditRoutes(ctx));
  await app.register(consultationRoutes(ctx));
  await app.register(workstationRoutes(ctx));
  await app.register(passkeyRoutes(ctx));
  await app.register(workstationServingRoutes(ctx));
  await app.register(integrationRoutes(ctx));
  await app.register(installerRoutes(ctx));
  await app.register(cloudRoutes(ctx));
  await app.register(projectRoutes(ctx));
  await app.register(projectPlanRoutes(ctx));
  await app.register(appDraftRoutes(ctx));
  await app.register(bootstrapRoutes(ctx));
  await app.register(repoInspectionRoutes(ctx));
  await app.register(prReplayRoutes(ctx));
  await app.register(projectWorkflowRoutes(ctx));
  await app.register(cardRoutes(ctx));
  await app.register(qaRoutes(ctx));
  await app.register(agentRoutes(ctx));
  await app.register(crewRoutes(ctx));
  await app.register(catalogueRoutes(ctx));
  await app.register(shiftRoutes(ctx));
  await app.register(deskRoutes(ctx));
  await app.register(ledgerRoutes(ctx));
  await app.register(industryBundleRoutes(ctx));
  await app.register(chatRoutes(ctx));
  await app.register(ceoRoutes(ctx));
  await app.register(threadRoutes(ctx));
  await app.register(vaultRoutes(ctx));
  await app.register(graphRoutes(ctx));
  await app.register(deliveryRoutes(ctx));
  await app.register(devopsRoutes(ctx));
  await app.register(providerRoutes(ctx));
  await app.register(orgProviderRoutes(ctx));
  await app.register(orgAppRoutes(ctx));
  await app.register(runRoutes(ctx));
  await app.register(commitAsRoutes(ctx));
  await app.register(releaseDocsPrepRoutes(ctx));
  await app.register(releaseSigningRoutes(ctx));
  await app.register(sharingRoutes(ctx));
  await app.register(testingRoutes(ctx));
  await app.register(scheduleRoutes(ctx));
  await app.register(briefPlaybookRoutes(ctx));
  await app.register(inboundRoutes(ctx));
  await app.register(hookRoutes(ctx));
  await app.register(relayIntegrationRoutes(ctx));
  await app.register(storageRoutes(ctx));
  await app.register(relayPublicRoutes(ctx));
  await app.register(journeyHookRoutes(ctx));
  await app.register(approvalRoutes(ctx));
  await app.register(interestRoutes(ctx));
  await app.register(digestRoutes(ctx));
  await app.register(researchRoutes(ctx));
  await app.register(intakeRoutes(ctx));
  await app.register(backlogRoutes(ctx));
  await app.register(sessionRoutes(ctx));
  await app.register(discoveryRoutes(ctx));
  await app.register(boardRoutes(ctx));
  await app.register(documentRoutes(ctx));
  await app.register(capabilityRoutes(ctx));
  await app.register(playbookRoutes(ctx));
  await app.register(journeyRoutes(ctx));
  await app.register(journeyWaitRoutes(ctx));
  await app.register(formSubmissionRoutes(ctx));
  await app.register(formsOfflineRoutes(ctx));
  await app.register(agentUxRoutes(ctx));
  await app.register(healthRoutes(ctx));
  await app.register(delegationRoutes(ctx));
  await app.register(governanceRoutes(ctx));
  await app.register(packRoutes(ctx));
  await app.register(intakeBatchRoutes(ctx));
  await app.register(hrRoutes(ctx));
  await app.register(designerRoutes(ctx));
  await app.register(outboundRoutes(ctx));
  await app.register(phaseRoutes(ctx));
  await app.register(reportingRoutes(ctx));
  await app.register(setupChecklistRoutes(ctx));
  await app.register(homeRoutes(ctx));
  await app.register(pushRoutes(ctx));
  await app.register(deviceRoutes(ctx));
  await app.register(watchRoutes(ctx));
  await app.register(phoneRoutes(ctx));
  await app.register(cardAttachmentRoutes(ctx));
  await app.register(gameUploadRoutes(ctx));
  await app.register(gameFileRoutes(ctx));
  await app.register(formRoutes(ctx));
  await app.register(publicFormAdminRoutes(ctx));
  await app.register(publicFormRoutes(ctx, { webRoot: () => (config.serveWeb ? webDistDir(config) : null) }));
  const assistantClient =
    opts.assistantClient !== undefined
      ? opts.assistantClient
      : config.anthropicApiKey
        ? (new Anthropic({
            apiKey: config.anthropicApiKey,
            maxRetries: 1,
            timeout: 60_000,
          }) as unknown as AnthropicLike)
        : null;
  await app.register(assistantRoutes(ctx, assistantClient));
  await app.register(costRoutes(ctx));
  await app.register(toolRoutes(ctx));
  await app.register(orgChartRoutes(ctx));
  await app.register(blogPlatformRoutes(ctx));
  await app.register(videoPlatformRoutes(ctx));
  await app.register(tiktokPlatformRoutes(ctx));
  await app.register(videoPushRoutes(ctx));
  await app.register(renderJobRoutes(ctx));
  await app.register(videoMediaRoutes(ctx));
  await app.register(blogApiRoutes(ctx));
  await app.register(orgApiKeyRoutes(ctx));
  await app.register(orgWebhookRoutes(ctx));
  await app.register(publicApiRoutes(ctx));
  await app.register(publicApiAdaRoutes(ctx));
  await app.register(publicApiRunRoutes(ctx));
  await app.register(blogPublicRoutes(ctx));
  await app.register(analyticsRoutes());
  for (const e of ctx.ext.list) {
    await e.setup?.(ctx);
    for (const r of e.routes ?? []) await app.register(r(ctx));
  }

  // Gateways: runner WS (/api/runner/ws) and browser WS (/api/ws).
  const runners = new RunnerRegistry();
  const gateway = new RunnerGateway(ctx);
  const browser = new BrowserGateway(ctx);
  const dispatcher = new Dispatcher(ctx);
  const reaper = new Reaper(ctx);
  const scheduler = new Scheduler(ctx);
  const signals = new SignalSweep(ctx);
  Object.assign(ctx.services, { runners, gateway, browser, dispatcher, reaper, scheduler, signals });
  ctx.services.cloud = { ssh: realSshConnector, github: createGithubApi(), pending: new Set() };
  ctx.services.chat = new ChatRelay(ctx);
  ctx.services.webhookRelay = new RelayHub(ctx);
  ctx.services.webhookRelay.start();
  ctx.services.copyAddresses = new CopyAddresses(ctx);
  ctx.services.copyAccess = new CopyAccess(ctx);
  ctx.services.copyAccess.start();
  ctx.services.copyDial = new CopyDialHub(ctx);
  ctx.services.commitProbe = new CommitProbeHub(ctx);
  ctx.services.ciSourceRead = new CiSourceReadHub(ctx);
  ctx.services.ciLog = new CiLogHub(ctx);
  ctx.services.formsOffline = createFormsOfflineService(ctx);
  ctx.services.storage = new StorageRelay({
    config: ctx.config.storage,
    lookup: async (orgId, connectionId) => {
      const r = await one<{ kind: StorageKind; workstation_id: string }>(
        ctx.pool,
        `SELECT kind, workstation_id FROM storage_connections WHERE id=$1 AND org_id=$2 AND status='active'`,
        [connectionId, orgId],
      );
      return r ? { kind: r.kind, workstationId: r.workstation_id } : undefined;
    },
    isOnline: (ws) => ctx.services.runners.isOnline(ws),
    send: (ws, type, payload) =>
      ctx.services.runners.send(ws, type as 'storage.write.open', payload as never, ctx.clock.now()),
    onOutcome: (id, outcome) =>
      recordWriteOutcome(ctx, id, outcome).catch((err) =>
        ctx.log.warn({ err: err?.name }, 'storage health update failed'),
      ),
    supportsDelete: async (ws) => {
      const r = await one<{ capabilities: string[] }>(
        ctx.pool,
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [ws],
      );
      return !!r?.capabilities?.includes(STORAGE_DELETE_CAPABILITY);
    },
    // Connection, kind, size, outcome and duration only: never a path, a name or content.
    log: (entry) => ctx.log.info({ storage: entry }, 'storage write'),
    // Connection, kind, submission, a hash of the path, outcome and duration: never the path (it can hold client names).
    logDelete: (entry) => ctx.log.info({ storage: { op: 'delete', ...entry } }, 'storage delete'),
    now: () => ctx.clock.now().getTime(),
  });
  ctx.services.storageRead = new StorageReadRelay({
    lookup: async (orgId, connectionId) => {
      const r = await one<{ kind: StorageKind; workstation_id: string }>(
        ctx.pool,
        `SELECT kind, workstation_id FROM storage_connections WHERE id=$1 AND org_id=$2 AND status='active'`,
        [connectionId, orgId],
      );
      return r ? { kind: r.kind, workstationId: r.workstation_id } : undefined;
    },
    isOnline: (ws) => ctx.services.runners.isOnline(ws),
    supportsRead: async (ws) => {
      const r = await one<{ capabilities: string[] }>(
        ctx.pool,
        'SELECT capabilities FROM workstation_capabilities WHERE workstation_id=$1',
        [ws],
      );
      return !!r?.capabilities?.includes(STORAGE_READ_CAPABILITY);
    },
    send: (ws, type, payload) =>
      ctx.services.runners.send(ws, type as 'storage.read.open', payload as never, ctx.clock.now()),
    // Connection, purpose, size, outcome and duration only: never a path, a name or content.
    log: (entry) => ctx.log.info({ storage: { op: 'read', ...entry } }, 'storage read'),
    now: () => ctx.clock.now().getTime(),
  });
  ctx.services.direct = new DirectUploads({
    lookup: async (orgId, connectionId) => {
      const r = await one<{ kind: StorageKind; workstation_id: string }>(
        ctx.pool,
        `SELECT kind, workstation_id FROM storage_connections WHERE id=$1 AND org_id=$2 AND status='active'`,
        [connectionId, orgId],
      );
      return r ? { kind: r.kind, workstationId: r.workstation_id } : undefined;
    },
    isOnline: (ws) => ctx.services.runners.isOnline(ws),
    send: (ws, type, payload) =>
      ctx.services.runners.send(ws, type as 'storage.grant.open', payload as never, ctx.clock.now()),
    // Connection, operation, outcome and duration only: never an address.
    log: (entry) => ctx.log.info({ storageDirect: entry }, 'storage direct'),
    now: () => ctx.clock.now().getTime(),
  });
  // After a restart nothing is served until the runners announce again (right after their welcome).
  await ctx.services.webhookRelay
    .markAllOffline()
    .catch((err) => app.log.warn({ err }, 'relay presence reset failed'));
  ctx.services.sessions = new SessionTurns(ctx);
  ctx.services.discovery = new DiscoveryService(ctx);
  ctx.services.board = new BoardService(ctx);
  await app.register(websocket, {
    options: {
      maxPayload: 8 * 1024 * 1024,
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(RUNNER_SUBPROTOCOL) ? RUNNER_SUBPROTOCOL : false,
    },
  });
  await app.register(async (inner) => {
    gateway.register(inner);
    browser.register(inner);
  });
  // After the websocket plugin: its onRoute hook must see the runner's copy-dial route to wrap it.
  await app.register(copyAddressRoutes(ctx));

  if (config.testClock) {
    app.post('/api/test/clock', async (req) => {
      const b = (req.body ?? {}) as { offsetMs?: number; advanceMs?: number };
      if (typeof b.offsetMs === 'number') clock.setOffset(b.offsetMs);
      if (typeof b.advanceMs === 'number') clock.advance(b.advanceMs);
      // Time-dependent housekeeping (lease expiry, accept timeout) runs immediately instead of on the next tick.
      await ctx.services.reaper.run();
      await ctx.services.scheduler.run();
      await ctx.services.scheduler.runMaintenance();
      await ctx.services.scheduler.runTickers();
      await ctx.services.signals.run();
      ctx.services.dispatcher.trigger();
      return { now: clock.now().toISOString(), offsetMs: clock.offsetMs };
    });
  }

  // The help videos live in the media container: /videos/* is forwarded there (404 when AOM_MEDIA_URL is unset).
  registerMediaProxy(app, config.mediaUrl, {
    maxConcurrentPerIp: config.mediaMaxConcurrentPerIp,
    ratePerMin: config.mediaRatePerMin,
  });

  if (config.serveWeb) {
    const root = webDistDir(config);
    if (root) {
      // `/` is the app for a visitor with a valid session and the landing page for everyone else. A stale cookie (the
      // session ended by a sign-out elsewhere, a password reset or an expiry) gets the landing page and is cleared, so
      // nobody is bounced to /login just for opening the site. The page differs by cookie: never share it.
      // The service worker must be revalidated on every load (an update has to reach the phone) and may control `/`; the
      // manifest and the offline page change with a release. Hashed `/assets/*` keep the default caching. (Set in onSend:
      // @fastify/static writes its own cache-control after `setHeaders`.)
      await app.register(fastifyStatic, { root, wildcard: false, index: false });
      app.addHook('onSend', async (req, reply) => {
        if (req.method !== 'GET' || reply.statusCode !== 200) return;
        const path = req.url.split('?')[0];
        if (path === '/sw.js') {
          void reply
            .header('cache-control', 'no-cache, no-store, must-revalidate')
            .header('service-worker-allowed', '/')
            .header('content-type', 'text/javascript; charset=utf-8');
        } else if (path === '/manifest.webmanifest')
          void reply
            .header('cache-control', 'no-cache')
            .header('content-type', 'application/manifest+json; charset=utf-8');
        else if (path === '/offline.html') void reply.header('cache-control', 'no-cache');
      });
      /**
       * Sends a built page. A page the extension lists in `publicAnalyticsPages` (matched on the route pattern, never on
       * the URL) gets the analytics tag when the hook returns a valid ID; the app shell (index.html) never does.
       */
      const sendPage = async (reply: FastifyReply, route: string, file: string) => {
        if (file !== 'index.html' && ctx.ext.analyticsPages.has(route)) {
          const id = await publicAnalyticsId(ctx);
          if (id) {
            const html = await readFile(join(root, file), 'utf8').catch(() => null);
            const tagged = html ? withAnalyticsTag(html, id) : null;
            if (tagged)
              return reply.header(ANALYTICS_HEADER, '1').type('text/html; charset=utf-8').send(tagged);
          }
        }
        return reply.sendFile(file);
      };
      app.get('/', async (req, reply) => {
        void reply.header('cache-control', 'no-cache').header('vary', 'Cookie');
        const token = req.cookies[SESSION_COOKIE];
        const valid = token ? !!(await lookupSession(ctx, token).catch(() => null)) : false;
        if (token && !valid) void reply.clearCookie(SESSION_COOKIE, { path: '/' });
        return sendPage(reply, '/', landingFor(req.cookies, root, valid));
      });
      // The public legal pages: prerendered from apps/web/src/legal/*.md at build time, for everyone (signed in or not).
      for (const doc of ['privacy', 'terms', 'trust', 'popia'] as const)
        app.get(`/${doc}`, (_req, reply) => {
          void reply.header('cache-control', 'no-cache');
          return sendPage(
            reply,
            `/${doc}`,
            existsSync(join(root, `${doc}.html`)) ? `${doc}.html` : 'index.html',
          );
        });
      // Public pages an extension builds into the dist (the hosted pricing page, license certificates).
      for (const page of ctx.ext.list.flatMap((e) => e.publicPages ?? []))
        app.get(page.route, (_req, reply) => {
          void reply.header('cache-control', 'no-cache');
          return sendPage(reply, page.route, existsSync(join(root, page.file)) ? page.file : 'index.html');
        });
    } else app.log.warn('AOM_SERVE_WEB is set but apps/web/dist was not found');
  }

  const unhookDecisions = registerDecisionHook(ctx);
  const unhookTaste = registerTasteHook(ctx);
  const unhookBudgets = registerBudgetHook(ctx);
  const unhookProviderCaps = registerProviderCapHook(ctx);
  const unhookPackReviewWaits = registerPackReviewWaitHook(ctx);
  const unhookDiscovery = ctx.services.discovery.registerHook();
  const unhookBoard = ctx.services.board.registerHook();
  const unhookHr = registerHrHook(ctx);
  const unhookCeoWakes = registerCeoWakes(ctx);
  const unhookDefinitions = registerDefinitionHook(ctx);
  const unhookDevops = registerDevopsMembershipHook(ctx);
  const unhookDevopsQuestions = registerDevopsQuestionHook(ctx);
  const unhookCeoReview = registerCeoReviewHook(ctx);
  if (config.push.enabled) ctx.services.push = registerPushNotifier(ctx);
  await notifier.start();
  // Simulation organizations: the simulated workstations come up with the server (not under tests unless asked for).
  const simulation = config.simulationHost ? new SimulationHostImpl(ctx) : undefined;
  if (simulation) ctx.services.simulation = simulation;
  if (opts.beforeBackground) await opts.beforeBackground(ctx);
  if (simulation && opts.background) await simulation.start();
  if (opts.background) {
    dispatcher.start();
    reaper.start();
    scheduler.start();
    signals.start();
  }
  // Answers given from a notification button reach the team once their undo window closes (also after a restart).
  const heldAnswers = opts.background ? startPendingAnswerWorker(ctx) : undefined;

  app.addHook('onClose', async () => {
    unhookDecisions();
    unhookTaste();
    unhookBudgets();
    unhookProviderCaps();
    unhookPackReviewWaits();
    unhookDiscovery();
    unhookBoard();
    unhookHr();
    unhookCeoWakes();
    unhookDefinitions();
    unhookDevops();
    unhookDevopsQuestions();
    unhookCeoReview();
    ctx.services.push?.stop();
    heldAnswers?.stop();
    await simulation?.stop();
    await signals.stop();
    await scheduler.stop();
    await dispatcher.stop();
    await reaper.stop();
    await gateway.stop();
    await browser.stop();
    ctx.services.webhookRelay?.stop();
    ctx.services.copyAccess?.stop();
    await notifier.stop();
    mailer.close();
    await pool.end();
  });
  return app;
}
