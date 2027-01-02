import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RELAY_BODY_HARD_MAX_BYTES,
  RELAY_KINDS,
  type RelayKind,
  STEP_UP_WINDOW_DEFAULT_SEC,
  STORAGE_HARD_MAX_FILE_BYTES,
  STORAGE_MAX_FILE_BYTES,
  SUPER_ADMIN_IDLE_DEFAULT_SEC,
} from '@aom/shared';
import { z } from 'zod';
import { senderOf } from './mail/sender.ts';
import { smtpTransportUrl } from './mail/smtp-url.ts';
import { parseTrustProxy, type TrustProxy } from './trust-proxy.ts';

/**
 * `AOM_EXTRA_ORIGINS`: comma-separated exact origins (`scheme://host[:port]`), normalised the way a browser sends the Origin
 * header. A wildcard, a path, a query, credentials or any other scheme than http(s) stops the boot: the list is what the
 * CSRF check trusts, so a typo must not quietly widen it.
 */
export function parseExtraOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const v = part.trim();
    if (!v) continue;
    const bad = (why: string): never => {
      throw new Error(`AOM_EXTRA_ORIGINS: "${v}" ${why}`);
    };
    if (v.includes('*')) {
      bad('is not allowed: wildcards are never accepted');
    }
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return bad('is not a valid origin (use scheme://host[:port])');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      bad('must be an http or https origin');
    }
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
      bad('must be an origin only (no path, query or credentials)');
    }
    if (!out.includes(u.origin)) out.push(u.origin);
  }
  return out;
}

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()),
    );

/**
 * AOM_VIDEO_ENCODE_THREADS: a whole number >= 1, else undefined (the renderer's default applies). Never fails the boot:
 * the renderer decides the default and lowers the value to the machine's cores.
 */
export function parseEncodeThreads(v: string | undefined): number | undefined {
  const s = v?.trim();
  return s && /^\d+$/.test(s) && Number(s) >= 1 ? Number(s) : undefined;
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().default('postgres://aom:aom@127.0.0.1:5433/aom'),
  AOM_PORT: z.coerce.number().int().min(0).max(65535).default(4600),
  AOM_HOST: z.string().default('127.0.0.1'),
  AOM_PUBLIC_ORIGIN: z.string().default('http://localhost:5173'),
  /** More origins the web app may be opened from (a LAN address next to the public one): comma-separated exact origins. */
  AOM_EXTRA_ORIGINS: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseExtraOrigins(v);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: (err as Error).message });
      }
    })
    .transform((v) => {
      try {
        return parseExtraOrigins(v);
      } catch {
        return [];
      }
    }),
  /** Owner-only addresses for running copies: the domain they are served on (unset: the feature is off). */
  AOM_COPY_DOMAIN: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(200).optional()),
  AOM_COPY_PORT: z.coerce.number().int().min(1).max(65535).default(4601),
  AOM_COPY_SCHEME: z.enum(['https', 'http']).default('https'),
  AOM_COPY_MAX_PIPES: z.coerce.number().int().min(1).max(10_000).default(256),
  AOM_SMTP_URL: z.string().default('smtp://127.0.0.1:1025'),
  AOM_MAIL_FROM: z.string().default('Guildwise HQ <noreply@aom.local>'),
  /** Journey steps that send one message to a person outside (Send a message). false: off on this server. */
  AOM_JOURNEY_MAIL: bool(true),
  AOM_JOURNEY_MAIL_PER_RUN: z.coerce.number().int().min(1).max(1000).default(5),
  AOM_JOURNEY_MAIL_PER_JOURNEY_HOUR: z.coerce.number().int().min(1).max(100000).default(20),
  AOM_JOURNEY_MAIL_PER_ORG_DAY: z.coerce.number().int().min(1).max(1000000).default(100),
  /** A server-wide hourly cap (a hosted server sets it); 0 = none. */
  AOM_JOURNEY_MAIL_SERVER_PER_HOUR: z.coerce.number().int().min(0).max(10000000).default(0),
  AOM_JOURNEY_CONTACT_STUCK_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  AOM_MIGRATE_ON_BOOT: bool(true),
  AOM_DATA_MIGRATIONS: bool(true),
  NODE_ENV: z.string().optional(),
  AOM_SECRET_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(16).optional()),
  AOM_SERVE_WEB: bool(false),
  AOM_WEB_DIST: z.string().optional(),
  AOM_MEDIA_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .url()
      .refine((u) => /^https?:\/\//.test(u), 'must be an http(s) URL')
      .optional(),
  ),
  /** Per client address: simultaneous /videos requests (0 = no limit) and requests per minute (0 = no limit). */
  AOM_MEDIA_MAX_CONCURRENT_PER_IP: z.coerce.number().int().min(0).max(1000).default(8),
  AOM_MEDIA_RATE_PER_MIN: z.coerce.number().int().min(0).max(100000).default(240),
  AOM_RATE_LIMIT: bool(true),
  /** A stop the runner has not confirmed after this many minutes is sent once more; after as long again the server ends the environment. */
  AOM_RUN_STOP_TIMEOUT_MIN: z.coerce.number().int().min(1).max(1440).default(10),
  /** Which proxies may set X-Forwarded-For; parsed by parseTrustProxy (trust-proxy.ts), which owns the validation. */
  AOM_TRUST_PROXY: z.string().optional(),
  AOM_TEST_CLOCK: bool(false),
  AOM_ALLOW_LOCAL_REMOTES: bool(false),
  AOM_MOCK_UI: bool(false),
  /** Dev and e2e only: do not register built-in `code` version 6 (the lean team flow), so new cards take the classic flow. */
  AOM_NO_LEAN_TEAM: bool(false),
  /** The workflow new projects start on (`code`, version 6 is the lean team flow). Existing projects keep theirs. */
  AOM_DEFAULT_WORKFLOW: z.string().min(1).default('code'),
  AOM_TOUR_AUTOSTART: bool(true),
  AOM_REPORTER_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  AOM_HYGIENE_SCHEDULE: bool(true),
  AOM_WEBHOOK_ALLOW_PRIVATE: bool(false),
  /** Platform ceiling for the shifts one workstation runs at once; 0 = no ceiling (backlog #76). */
  AOM_MAX_SHIFTS_PER_WORKSTATION: z.coerce.number().int().min(0).max(100000).default(16),
  /** Where the packaged runner (`aom-runner-<version>.tgz`, `pnpm package:runner`) is served from. */
  AOM_RUNNER_RELEASE_DIR: z.string().optional(),
  AOM_DESKTOP_RELEASE_DIR: z.string().optional(),
  /** The support address new Contact us requests are emailed to, until the super admin sets one in the platform settings. */
  AOM_SUPPORT_EMAIL: z.string().optional(),
  /** From address of the support mails to the customer (acknowledgement, replies), e.g. `Guildwise HQ Support <support@guildwisehq.com>`. Unset: AOM_MAIL_FROM. */
  AOM_SUPPORT_FROM: z.string().optional(),
  /** Inbound e-mail (docs/SELF-HOSTING.md "Inbound e-mail"): the mail provider that posts to `/api/inbound/mail/<provider>`. Unset: no inbound mail. `fake` is for development and tests. */
  AOM_INBOUND_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['postmark', 'sendgrid', 'fake']).optional(),
  ),
  /** The domain organisation addresses are made on (`<slug>-<random>@<domain>`), e.g. `in.guildwisehq.com`. */
  AOM_INBOUND_DOMAIN: z.string().optional(),
  /** Shared secret of the provider webhook: the password of the Basic-auth URL given to Postmark or SendGrid (or the `X-AOM-Inbound-Secret` header). */
  AOM_INBOUND_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(16).optional()),
  /** Largest message (all parts, attachments included) that is stored; bigger ones are recorded as skipped. */
  AOM_INBOUND_MAX_BYTES: z.coerce.number().int().min(10_000).max(35_000_000).default(10_000_000),
  /** Messages one organisation can receive per hour; more are recorded as skipped. */
  AOM_INBOUND_RATE_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(60),
  AOM_INBOUND_RATE_PER_SENDER_PER_HOUR: z.coerce.number().int().min(0).max(100_000).default(20),
  /** Spam score (SpamAssassin scale) from which a message is skipped as spam. */
  AOM_INBOUND_SPAM_THRESHOLD: z.coerce.number().min(0).max(100).default(5),
  /** Anthropic API key for the public landing-page assistant (a secret: never sent to the browser, never logged). */
  ANTHROPIC_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(8).optional()),
  /** Kill switch of the assistant: `off` or `public` (landing page). Unset: `public` when a key is set, else `off`. */
  AOM_ASSISTANT: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['off', 'public']).optional()),
  /** Spend ceiling per UTC day for the public assistant, in US dollars. */
  AOM_ASSISTANT_PUBLIC_DAILY_USD: z.coerce.number().min(0).max(10_000).default(2),
  /** Model of the public assistant. */
  AOM_ASSISTANT_MODEL_PUBLIC: z.string().min(1).default('claude-haiku-4-5'),
  /** Weekly blog digest mail (Monday 08:00 Africa/Johannesburg). Switch off with AOM_BLOG_DIGEST=false (the platform setting can also stop it). */
  AOM_BLOG_DIGEST: bool(true),
  /**
   * Shows the "Share diagnostic data with Guildwise" consent switch to customer organizations (default off). Keep it off
   * until the consent text (packages/shared/src/orgs/diagnostics-consent.ts) has been reviewed under POPIA. The platform
   * organization (the owner's own) always has the switch.
   */
  AOM_DIAGNOSTICS_CONSENT_CUSTOMERS: bool(false),
  /** The Monday briefing mail per member (Monday 08:00 in the organization's time zone). Switch off with AOM_WEEKLY_BRIEFING=false. */
  AOM_WEEKLY_BRIEFING: bool(true),
  /** LinkedIn app credentials, only needed to renew the organization token with its refresh token. */
  AOM_LINKEDIN_CLIENT_ID: z.string().optional(),
  AOM_LINKEDIN_CLIENT_SECRET: z.string().optional(),
  AOM_YOUTUBE_CLIENT_ID: z.string().optional(),
  AOM_YOUTUBE_CLIENT_SECRET: z.string().optional(),
  AOM_TIKTOK_CLIENT_KEY: z.string().optional(),
  AOM_TIKTOK_CLIENT_SECRET: z.string().optional(),
  AOM_VIDEO_DIR: z.string().optional(),
  /** Which half of the video pipeline this worker runs: render, publish, or all (default). */
  AOM_VIDEO_ROLE: z.enum(['render', 'publish', 'all']).default('all'),
  /** Shared secret of the artifact push (PUT /api/worker/video/...); unset: the endpoint does not exist. */
  AOM_VIDEO_WORKER_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(24).optional()),
  /** The port of the publish worker's small push server (only when AOM_VIDEO_WORKER_TOKEN is set). */
  AOM_VIDEO_WORKER_PORT: z.coerce.number().int().min(1).max(65535).default(4610),
  /** Retired (R16): the old DB-connected render worker's push target. The app warns, the video-worker entry refuses it. */
  AOM_VIDEO_PUSH_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  AOM_VIDEO_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(100_000_000)
    .default(5 * 1024 ** 3),
  /**
   * Render worker: libx264 threads of each encode (default 4, lowered to the cores). Bounds the render's memory on any
   * machine; a missing or invalid value uses the default.
   */
  AOM_VIDEO_ENCODE_THREADS: z.string().optional().transform(parseEncodeThreads),
  /** Overall running time of a regression suite job before it ends as timed out (partial results kept). */
  AOM_SUITE_JOB_TIMEOUT_MINUTES: z.coerce.number().int().min(30).max(1440).default(240),
  /** The planner's target running time of one batch of a regression suite job. */
  AOM_SUITE_JOB_BATCH_MINUTES: z.coerce.number().int().min(5).max(120).default(20),
  /**
   * Simulation organizations: host their simulated workstation (a mock runner the server starts and supervises).
   * Unset: on, except under tests.
   */
  AOM_SIMULATION_HOST: z.preprocess(
    (v) => (v === '' || v === undefined ? (process.env.NODE_ENV === 'test' ? 'false' : 'true') : v),
    bool(true),
  ),
  /** Where simulated workstations keep their files (runner data, local repositories). Default: a folder in the temp dir. */
  AOM_SIMULATION_DIR: z.string().optional(),
  /** The runner entry file the server starts for a simulation (`aom-runner.mjs`). Unset: unpacked from the runner release, or found in the repo. */
  AOM_SIMULATION_RUNNER_BIN: z.string().optional(),
  /** How the simulated runner reaches this server. Unset: `http://127.0.0.1:<AOM_PORT>`. */
  AOM_SIMULATION_SERVER_URL: z.string().optional(),
  /** Web Push (docs/SELF-HOSTING.md "Web Push"): the VAPID key pair (`node dist/vapid-generate.mjs` in the app container) and a contact (`mailto:` or `https:`). All three must be set, else push is off. */
  AOM_VAPID_PUBLIC_KEY: z.string().optional(),
  AOM_VAPID_PRIVATE_KEY: z.string().optional(),
  AOM_VAPID_SUBJECT: z.string().optional(),
  /** A workstation must stay disconnected this long before its owner is notified (restarts and updates reconnect within it). */
  AOM_PUSH_OFFLINE_GRACE_SECONDS: z.coerce.number().int().min(0).max(3600).default(120),
  /** A decision push waits up to this long for the CEO's advice, so one notification carries it (0: push at once). */
  AOM_PUSH_ADVICE_WAIT_SECONDS: z.coerce.number().int().min(0).max(900).default(180),
  /** Project graphs (docs/design/project-graphs.md): every project gets a vault and its code graph is indexed on the workstation. A kill switch, on by default. */
  /** Persona chats (R3c) are removed from the lists after this many days without a message (0: keep for ever). */
  AOM_PERSONA_CHAT_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(90),
  AOM_PROJECT_GRAPHS: bool(true),
  /** Inbound webhook relay (business mode). */
  AOM_RELAY_MAX_BODY_BYTES: z.coerce.number().int().min(1).max(RELAY_BODY_HARD_MAX_BYTES).default(1_048_576),
  AOM_RELAY_RATE_PER_MINUTE: z.coerce.number().int().min(1).max(100000).default(60),
  AOM_RELAY_RATE_BURST: z.coerce.number().int().min(1).max(10000).default(20),
  AOM_RELAY_TIMEOUT_MS: z.coerce.number().int().default(5000),
  AOM_RELAY_TIMEOUTS: z.string().default(''),
  /** Per kind body limits, `kind=bytes,kind=bytes` (docs/SELF-HOSTING.md). */
  AOM_RELAY_MAX_BODY_BYTES_BY_KIND: z.string().default(''),
  AOM_RELAY_RETRY_AFTER_SEC: z.coerce.number().int().min(1).max(3600).default(60),
  AOM_RELAY_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(100000).default(200),
  AOM_RELAY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Storage connections (the write relay to a firm's own storage; nothing is kept on this server). */
  AOM_STORAGE_WRITE_TIMEOUT_MS: z.coerce.number().int().min(5000).max(300000).default(60000),
  AOM_STORAGE_MAX_FILE_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(STORAGE_HARD_MAX_FILE_BYTES)
    .default(STORAGE_MAX_FILE_BYTES),
  AOM_STORAGE_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(20),
  /** Reading a form submission at a journey gate (docs/investigations/APP-5, 4.4): the read and inline limits. */
  AOM_SUBMISSION_VIEW_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(STORAGE_HARD_MAX_FILE_BYTES)
    .default(STORAGE_HARD_MAX_FILE_BYTES),
  AOM_SUBMISSION_VIEW_INLINE_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(STORAGE_HARD_MAX_FILE_BYTES)
    .default(15 * 1024 * 1024),
  AOM_SUBMISSION_VIEW_PER_USER_PER_MIN: z.coerce.number().int().min(1).max(100000).default(60),
  /** Public forms (docs/security/public-forms.md). */
  AOM_FORMS_POW_BITS: z.coerce.number().int().min(0).max(22).default(16),
  AOM_FORMS_MIN_FILL_MS: z.coerce.number().int().min(0).max(600000).default(3000),
  AOM_FORMS_SESSION_TTL_MIN: z.coerce.number().int().min(1).max(1440).default(240),
  AOM_FORMS_SUBMISSION_TTL_MIN: z.coerce.number().int().min(1).max(1440).default(120),
  AOM_FORMS_MAX_FILES: z.coerce.number().int().min(1).max(100).default(20),
  AOM_FORMS_MAX_SUBMISSION_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(100 * 1024 * 1024),
  AOM_FORMS_IP_PER_MIN: z.coerce.number().int().min(1).max(100000).default(120),
  AOM_FORMS_IP_BURST: z.coerce.number().int().min(1).max(100000).default(60),
  AOM_FORMS_IP_SUBMITS_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(10),
  AOM_FORMS_IP_SUBMIT_BURST: z.coerce.number().int().min(1).max(100000).default(5),
  AOM_FORMS_FORM_SUBMITS_PER_MIN: z.coerce.number().int().min(1).max(100000).default(60),
  AOM_FORMS_FORM_SUBMIT_BURST: z.coerce.number().int().min(1).max(100000).default(30),
  // Runner offline: the secure link flow (docs/security/public-forms.md, T-off-1..5)
  /** Public form files to OneDrive, Google Drive and S3 go browser to storage. Off: every destination relays. */
  AOM_FORMS_DIRECT_UPLOADS: bool(true),
  AOM_FORMS_OFFLINE_IP_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(3),
  AOM_FORMS_OFFLINE_IP_BURST: z.coerce.number().int().min(1).max(1000).default(2),
  AOM_FORMS_OFFLINE_FORM_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(30),
  AOM_FORMS_STARTS_PER_FORM_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(30),
  AOM_FORMS_OFFLINE_MAX_OPEN: z.coerce.number().int().min(1).max(1000000).default(500),
  AOM_FORMS_OFFLINE_HOLD_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  AOM_FORMS_OFFLINE_LINK_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  AOM_FORMS_OFFLINE_SETTLE_SEC: z.coerce.number().int().min(0).max(3600).default(30),
  // ---- security hardening (1.10.0; docs/SELF-HOSTING.md "Security settings")
  /** Seals the two-factor seeds (R11). At least 32 characters and never equal to AOM_SECRET_KEY. Unset: a key derived from the secret key (a warning in production). */
  AOM_TWO_FACTOR_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  /** Account and IP lockout after repeated failed sign-ins (R2). */
  AOM_LOGIN_LOCKOUT: bool(true),
  /** Who gets the "new sign-in" mail: everyone (D2), super admins only, or nobody. */
  AOM_SIGNIN_NOTICES: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['all', 'super_admin', 'off']).default('all'),
  ),
  /** Invitation limits (R10): per organization per hour, per inviting person per day, pending per organization. */
  AOM_INVITE_PER_ORG_HOUR: z.coerce.number().int().min(1).max(100_000).default(20),
  AOM_INVITE_PER_ACTOR_DAY: z.coerce.number().int().min(1).max(100_000).default(50),
  AOM_INVITE_PENDING_MAX: z.coerce.number().int().min(1).max(100_000).default(50),
  /** How long a second factor (or password) proof stays fresh for "Confirm it's you" (R5). Production: at most 600. */
  AOM_STEP_UP_WINDOW_SEC: z.coerce
    .number()
    .int()
    .min(30)
    .max(7 * 86_400)
    .default(STEP_UP_WINDOW_DEFAULT_SEC),
  /** Idle limit of a super-admin session (R4). Production: at most 1800. */
  AOM_SUPER_ADMIN_IDLE_SEC: z.coerce
    .number()
    .int()
    .min(60)
    .max(7 * 86_400)
    .default(SUPER_ADMIN_IDLE_DEFAULT_SEC),
  /** Env defaults of the two security settings (R27, R28); the platform setting and a hosting lock win. */
  AOM_REQUIRE_SIGNED_RUNNERS: bool(false),
  AOM_ENFORCE_TWO_FACTOR: bool(false),
  AOM_REFUSE_LEGACY_TWO_FACTOR: bool(false),
  /** Own-key mode (R27): the minisign public key this server trusts for runner releases instead of the official one. */
  AOM_RUNNER_RELEASE_PUBKEY: z.string().optional(),
  /** The platform team's organization and project (R17-1): server config, no longer a super-admin setting. */
  AOM_PLATFORM_TEAM_ORG_ID: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()),
  AOM_PLATFORM_TEAM_PROJECT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()),
  LOG_LEVEL: z.string().default('info'),
});

/**
 * `AOM_RUNNER_RELEASE_PUBKEY`: a minisign public key, either the key line alone (`RW...`, base64 of 42 bytes starting
 * `Ed`) or the whole `.pub` file (`untrusted comment:` line plus the key line). Returns the key line; anything else
 * (a secret key among them) stops the boot. Unset: undefined (the official key applies).
 */
export function parseRunnerReleasePubkey(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (/secret key/i.test(v))
    throw new Error('AOM_RUNNER_RELEASE_PUBKEY looks like a minisign SECRET key: give the public key only');
  const lines = v
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const key =
    lines.length === 2 && lines[0]?.startsWith('untrusted comment:')
      ? lines[1]
      : lines.length === 1
        ? lines[0]
        : undefined;
  if (!key || !/^RW[A-Za-z0-9+/]{54}$/.test(key) || Buffer.from(key, 'base64').length !== 42)
    throw new Error(
      'AOM_RUNNER_RELEASE_PUBKEY is not a minisign public key (expected the "RW..." line of the .pub file)',
    );
  return key;
}

/** Non-fatal configuration problems, logged at boot (the server still starts). */
export function configWarnings(config: Config): string[] {
  const out: string[] = [];
  if (config.production && !config.twoFactorKey)
    out.push(
      'AOM_TWO_FACTOR_KEY is not set: two-factor seeds are sealed with a key derived from AOM_SECRET_KEY. Set a separate key (openssl rand -base64 48); existing seeds are re-sealed automatically.',
    );
  // R16: the database-connected remote render mode is retired; the app only warns (a self-hosted app never fails to boot
  // over it), the video-worker entry refuses to start with it
  if (config.videoPushUrl)
    out.push(
      'AOM_VIDEO_PUSH_URL is set but no longer used: remote render workers use `video-worker --remote` with AOM_RENDER_SERVER_URL and their own token (Platform > Video > Render workers).',
    );
  // Card 20: smtp:// on 465 is upgraded to smtps:// (createMailer). Never put the URL here: it holds the SMTP password.
  if (smtpTransportUrl(config.smtpUrl).upgraded)
    out.push(
      'AOM_SMTP_URL uses smtp:// with port 465: mail is sent over TLS as smtps://. Write smtps:// for port 465 (or smtp:// with port 587) to silence this warning.',
    );
  // A From without an address makes the relay reject the mail (550 missing From): the mailer refuses or ignores it
  if (!senderOf(config.mailFrom))
    out.push('AOM_MAIL_FROM has no e-mail address: no mail will be sent until it does.');
  if (config.supportFrom && !senderOf(config.supportFrom))
    out.push('AOM_SUPPORT_FROM has no e-mail address: support mail is sent From AOM_MAIL_FROM.');
  // A From without an address is warned about above; here only the relay that was never set.
  if (config.journeyMail.on && !config.journeyMail.ready && senderOf(config.mailFrom))
    out.push('Send a message steps cannot go live: set AOM_SMTP_URL to the mail relay of this server.');
  return out;
}

export interface Config {
  /**
   * The environment this configuration was read from (extensions read their own settings from it). Non-enumerable, so
   * logging or spreading the config never copies it (it holds every secret); spread copies keep it through
   * `withConfig`.
   */
  env: Readonly<Record<string, string | undefined>>;
  /** `NODE_ENV=production`. */
  production: boolean;
  databaseUrl: string;
  port: number;
  host: string;
  publicOrigin: string;
  /** Further exact origins accepted by the CSRF and WebSocket origin checks (`AOM_EXTRA_ORIGINS`), normalised. */
  extraOrigins: string[];
  /** Owner-only addresses of running copies (2.0 B7). `domain` null: the feature is off. */
  copy: { domain: string | null; port: number; scheme: 'https' | 'http'; maxPipes: number };
  smtpUrl: string;
  mailFrom: string;
  /**
   * Send a message journey steps. `ready`: the switch is on, AOM_SMTP_URL was set explicitly (not the local default) and
   * AOM_MAIL_FROM has an address. Limits per run, per journey and clock hour, per organization and UTC day, and an
   * optional server-wide hourly cap (0 = none).
   */
  journeyMail: {
    on: boolean;
    ready: boolean;
    perRun: number;
    perJourneyHour: number;
    perOrgDay: number;
    serverPerHour: number;
    contactStuckDays: number;
  };
  migrateOnBoot: boolean;
  /** Run the boot data migrations (`orgs-2026-10`, ...) after the SQL migrations. */
  dataMigrations: boolean;
  /** Encrypts the two-factor seeds at rest. Unset: a random key kept in the database (set it in production). */
  secretKey: string | undefined;
  serveWeb: boolean;
  webDist: string | undefined;
  /** The media service (help videos), e.g. `http://media:80`: `/videos/*` is forwarded there. Unset: videos are off. */
  mediaUrl: string | undefined;
  mediaMaxConcurrentPerIp: number;
  mediaRatePerMin: number;
  rateLimit: boolean;
  /** Minutes until an unconfirmed run.stop is sent again, and again until the environment is ended (`AOM_RUN_STOP_TIMEOUT_MIN`). */
  runStopTimeoutMin: number;
  /** Which proxies may set `X-Forwarded-For` (`AOM_TRUST_PROXY`); unset: loopback only. Decides `req.ip` for every per-address limit. */
  trustProxy: TrustProxy;
  testClock: boolean;
  /** Accept `file://` and absolute-path git remotes (tests and the e2e harness only). */
  allowLocalRemotes: boolean;
  /** Mock-runtime card fields (Mock script, ...) are shown in the UI and accepted on the API (dev and e2e only). */
  mockUi: boolean;
  /** Dev and e2e only: `code` version 6 (the lean team flow) is not registered at boot (`AOM_NO_LEAN_TEAM`). */
  noLeanTeam: boolean;
  /** The workflow a new project starts on when the request names none (`code`). */
  defaultWorkflow: string;
  /** A user who has never seen the first-login tour gets it on their first visit (off in the e2e suite, which switches it on per user). */
  tourAutostart: boolean;
  /** How often the signal sweep (ceo/signals.ts) releases expired holds, runs the signal detectors, queues the CEO's daily review and the topics sweep. */
  reporterSeconds: number;
  /** Run the workstations' scheduled repository hygiene (each workstation's own cadence). "Run hygiene now" always works. */
  hygieneSchedule: boolean;
  /** Platform ceiling for a workstation's shift limit (its owner sets the limit on the Workstations page); 0 = none. */
  maxShiftsPerWorkstation: number;
  /** Let outgoing webhooks reach loopback and private-network addresses (local tests; off in production). */
  webhookAllowPrivate: boolean;
  /** Directory holding the runner release tarballs; undefined: the usual places are tried. */
  runnerReleaseDir: string | undefined;
  /** Directory holding the desktop app's `latest.json` and files; undefined: `desktop/` in the runner release directory. */
  desktopReleaseDir?: string | undefined;
  /** Fallback support address (the platform setting wins). */
  supportEmail: string | undefined;
  /** From address for support mails to customers; undefined: the normal `mailFrom`. */
  supportFrom: string | undefined;
  /** Inbound e-mail by provider webhook; `provider` undefined: switched off. */
  inbound: {
    provider: 'postmark' | 'sendgrid' | 'fake' | undefined;
    domain: string | undefined;
    secret: string | undefined;
    maxMessageBytes: number;
    ratePerHour: number;
    /** Per sender address and organisation; 0 = off. */
    ratePerSenderPerHour: number;
    spamThreshold: number;
  };
  /** Key of the Anthropic API (the public assistant); undefined: the assistant is off. */
  anthropicApiKey: string | undefined;
  /** The assistant kill switch (`AOM_ASSISTANT`): `public` only when a key is set and it is not switched off. */
  assistantMode: 'off' | 'public';
  assistantPublicDailyUsd: number;
  /** Days a persona chat may sit unused before it is removed (0: never). */
  personaChatRetentionDays: number;
  assistantModelPublic: string;
  /** Send the weekly blog digest (env switch; the super admin's blog settings are a second switch). */
  blogDigest: boolean;
  /** Customer organizations may see and set the diagnostic-data consent (AOM_DIAGNOSTICS_CONSENT_CUSTOMERS). */
  diagnosticsConsentForCustomers: boolean;
  /** Send the Monday briefing mails. */
  weeklyBriefing: boolean;
  linkedinClientId: string | undefined;
  linkedinClientSecret: string | undefined;
  /** OAuth client of the Google Cloud project that owns the YouTube channel's refresh token. */
  youtubeClientId: string | undefined;
  youtubeClientSecret: string | undefined;
  /** The TikTok developer app (Login Kit + Content Posting API): AOM_TIKTOK_CLIENT_KEY / AOM_TIKTOK_CLIENT_SECRET. */
  tiktokClientKey: string | undefined;
  tiktokClientSecret: string | undefined;
  /** Where rendered videos live (rw in the video worker, ro in the app). */
  videoDir: string;
  /** The disk budget of rendered videos in bytes (AOM_VIDEO_MAX_BYTES, default 5 GB). */
  videoMaxBytes: number;
  /** AOM_VIDEO_ROLE: `render`, `publish` or `all` (default). */
  videoRole: 'render' | 'publish' | 'all';
  /** AOM_VIDEO_WORKER_TOKEN: the bearer token of the artifact push; undefined = the push endpoint is off. */
  videoWorkerToken: string | undefined;
  videoWorkerPort: number;
  /** AOM_VIDEO_PUSH_URL: retired (R16); read only to warn at boot (`configWarnings`). The video-worker entry refuses it. */
  videoPushUrl: string | undefined;
  /** AOM_VIDEO_ENCODE_THREADS; undefined = the renderer's default (4). The renderer lowers it to the machine's cores. */
  videoEncodeThreads: number | undefined;
  /** AOM_SUITE_JOB_TIMEOUT_MINUTES (default 240) and AOM_SUITE_JOB_BATCH_MINUTES (default 20). */
  suiteJobTimeoutMinutes: number;
  suiteJobBatchMinutes: number;
  /** `projectGraphs.enabled` (docs/design/project-graphs.md section 13). */
  projectGraphs: { enabled: boolean };
  logLevel: string;
  /** Storage connections: the write relay limits. */
  storage: { writeTimeoutMs: number; maxFileBytes: number; maxInFlight: number };
  /** Reading a form submission at a journey gate: the largest file read, the largest shown in the page, a rate per user. */
  submissionView: { maxBytes: number; inlineMaxBytes: number; perUserPerMinute: number };
  /** Public forms: bot protection, submission limits and the rate buckets. */
  publicForms: {
    powBits: number;
    minFillMs: number;
    sessionTtlMin: number;
    submissionTtlMin: number;
    maxFiles: number;
    maxSubmissionBytes: number;
    ipPerMin: number;
    ipBurst: number;
    ipSubmitsPerHour: number;
    ipSubmitBurst: number;
    formSubmitsPerMin: number;
    formSubmitBurst: number;
    /** Runner offline: requests for a secure link per address and hour (burst), per form and hour, open cases per organization. */
    offlineIpPerHour: number;
    offlineIpBurst: number;
    offlineFormPerHour: number;
    /** Journey runs or workflow cards a public form may start per hour; past it the submissions are held. */
    startsPerFormPerHour: number;
    directUploads: boolean;
    offlineMaxOpen: number;
    /** Days a case waits for the runner, days the secure link lasts (a form setting overrides it), seconds a runner must stay connected before links go out. */
    offlineHoldDays: number;
    offlineLinkDays: number;
    offlineSettleSec: number;
  };
  /** Inbound webhook relay (business mode). */
  relay: {
    /** Largest request body forwarded (`AOM_RELAY_MAX_BODY_BYTES`); bigger is a 413. */
    maxBodyBytes: number;
    /** The body limit of each kind (`AOM_RELAY_MAX_BODY_BYTES_BY_KIND`, whatsapp_cloud at least 3 MiB); bigger is a 413. */
    maxBodyBytesByKind: Record<RelayKind, number>;
    perMinute: number;
    burst: number;
    /** How long the server waits for the runner's answer, per kind (`AOM_RELAY_TIMEOUT_MS`, `AOM_RELAY_TIMEOUTS`). */
    timeoutMs: Record<RelayKind, number>;
    retryAfterSec: number;
    maxInFlight: number;
    retentionDays: number;
  };
  /** Host the simulated workstations of simulation organizations (see src/simulation). */
  simulationHost: boolean;
  simulationDir: string;
  simulationRunnerBin: string | undefined;
  simulationServerUrl: string | undefined;
  /** Cookie `Secure` flag: true when the public origin is https. */
  secureCookies: boolean;
  /** Seals the two-factor seeds (`AOM_TWO_FACTOR_KEY`); undefined: derived from the secret key (R11). */
  twoFactorKey: string | undefined;
  /** Account and IP lockout after failed sign-ins (`AOM_LOGIN_LOCKOUT`, R2). */
  loginLockout: boolean;
  /** Who is mailed about a new sign-in (`AOM_SIGNIN_NOTICES`, R4/D2). */
  signinNotices: 'all' | 'super_admin' | 'off';
  /** Invitation limits (R10). */
  invites: { perOrgHour: number; perActorDay: number; pendingMax: number };
  /** Freshness window of "Confirm it's you" in seconds (`AOM_STEP_UP_WINDOW_SEC`, R5). */
  stepUpWindowSec: number;
  /** Idle limit of a super-admin session in seconds (`AOM_SUPER_ADMIN_IDLE_SEC`, R4). */
  superAdminIdleSec: number;
  /** Env defaults of the security settings (R27, R28); the effective value is `securitySetting()` (auth/security-settings.ts). */
  securityDefaults: {
    requireSignedRunners: boolean;
    enforceTwoFactor: boolean;
    refuseLegacyTwoFactor: boolean;
  };
  /** Own-key mode: the minisign public key line trusted for runner releases (`AOM_RUNNER_RELEASE_PUBKEY`); undefined: the official key. */
  runnerReleasePubkey: string | undefined;
  /** The platform team's designation from server config (R17-1); both undefined: not set by env. */
  platformTeam: { orgId: string | undefined; projectId: string | undefined };
  /** Web Push: `enabled` only with a complete, valid VAPID configuration. */
  push: {
    enabled: boolean;
    publicKey: string | undefined;
    privateKey: string | undefined;
    subject: string | undefined;
    offlineGraceSeconds: number;
    /** How long a decision push waits for the CEO's advice (0: no wait). */
    adviceWaitSeconds: number;
  };
}

const clampMs = (n: number) => Math.min(15_000, Math.max(1000, n));

/** The valid `kind=number` entries of a comma list; an unknown kind or a non-number is skipped. */
function relayKindEntries(list: string): Array<[RelayKind, number]> {
  const out: Array<[RelayKind, number]> = [];
  for (const part of list.split(',')) {
    const [k, v] = part.split('=').map((x) => x.trim());
    const n = Number(v);
    if (k && (RELAY_KINDS as readonly string[]).includes(k) && Number.isFinite(n))
      out.push([k as RelayKind, n]);
  }
  return out;
}

/** The forward timeout of each relay kind: the default, then `kind=ms,kind=ms` overrides, each clamped to 1..15 s. */
export function relayTimeouts(fallback: number, overrides: string): Record<RelayKind, number> {
  const out = Object.fromEntries(RELAY_KINDS.map((k) => [k, clampMs(fallback)])) as Record<RelayKind, number>;
  for (const [k, n] of relayKindEntries(overrides)) out[k] = clampMs(Math.trunc(n));
  return out;
}

/** Meta sends WhatsApp webhook payloads of up to 3 MB. */
export const WHATSAPP_CLOUD_MIN_BODY_BYTES = 3_145_728;

/**
 * The body limit of each relay kind: an override (clamped to 1..RELAY_BODY_HARD_MAX_BYTES), else for whatsapp_cloud the
 * larger of 3 MiB and the global limit, else the global limit.
 */
export function relayBodyLimits(global: number, overrides: string): Record<RelayKind, number> {
  const out = Object.fromEntries(RELAY_KINDS.map((k) => [k, global])) as Record<RelayKind, number>;
  out.whatsapp_cloud = Math.max(WHATSAPP_CLOUD_MIN_BODY_BYTES, global);
  for (const [k, n] of relayKindEntries(overrides))
    out[k] = Math.min(RELAY_BODY_HARD_MAX_BYTES, Math.max(1, Math.trunc(n)));
  return out;
}

/** The keys that may come from a file instead (`<NAME>_FILE`, a Docker/compose secret): release-readiness O5. */
export const KEY_FILE_VARS = ['AOM_SECRET_KEY', 'AOM_TWO_FACTOR_KEY'] as const;

/**
 * Reads `AOM_SECRET_KEY_FILE` and `AOM_TWO_FACTOR_KEY_FILE` (trimmed) into a copy of the environment for the schema. Refuses
 * a key set both ways, and an unreadable or empty file; the error names the variable, the path and the errno, never the
 * content. The values never reach `process.env` or `config.env`.
 */
export function resolveKeyFiles(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of KEY_FILE_VARS) {
    const file = env[`${name}_FILE`];
    if (file === undefined || file === '') continue;
    if (env[name])
      throw new Error(
        `${name} and ${name}_FILE are both set: keep only the file (remove ${name} from the environment and the .env file).`,
      );
    let text: string;
    try {
      text = readFile(file);
    } catch (err) {
      throw new Error(
        `${name}_FILE ${file} cannot be read: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
    const value = text.trim();
    if (!value) throw new Error(`${name}_FILE ${file} is empty.`);
    out[name] = value;
  }
  return out;
}

/**
 * `AOM_COPY_DOMAIN`: the site running copies are served on. It must be a site of its own, or a copy's JavaScript could
 * reach the app with the owner's session: not the app's host, not its parent or child, and not sharing its last two
 * labels. `http` is only allowed for a `.localhost` domain (local development and tests).
 */
export function copyDomainOf(raw: string | undefined, publicOrigin: string, scheme: string): string | null {
  const d = raw
    ?.trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!d) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d))
    throw new Error(`AOM_COPY_DOMAIN: "${raw}" is not a domain name (for example guildwise.run).`);
  if (scheme === 'http' && !d.endsWith('.localhost'))
    throw new Error('AOM_COPY_SCHEME=http is only allowed with a .localhost AOM_COPY_DOMAIN.');
  let host: string;
  try {
    host = new URL(publicOrigin).hostname.toLowerCase();
  } catch {
    return d;
  }
  const site = (h: string) => h.split('.').slice(-2).join('.');
  // browsers keep every `*.localhost` name apart, so the bare `localhost` app may sit next to `copy.localhost`
  const local = d.endsWith('.localhost');
  const bad =
    d === host ||
    host.endsWith(`.${d}`) ||
    (host !== 'localhost' && d.endsWith(`.${host}`)) ||
    (site(d) === site(host) && !local);
  if (bad)
    throw new Error(
      `AOM_COPY_DOMAIN: "${d}" must be a different site from the app (${host}): copies are code the team wrote and must not share the app's cookies.`,
    );
  return d;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const raw = resolveKeyFiles(env);
  const e = EnvSchema.parse(raw);
  // Production must not run on the fallback key kept in the database: a dump of the database alone would then hold the
  // key next to the data it protects (two-factor seeds, connected-account tokens, signed links).
  if (e.NODE_ENV === 'production' && !e.AOM_SECRET_KEY)
    throw new Error(
      'AOM_SECRET_KEY is required in production: set it to a long random string (for example `openssl rand -base64 32`) and keep it with your backups.',
    );
  if (e.AOM_TWO_FACTOR_KEY && e.AOM_SECRET_KEY && e.AOM_TWO_FACTOR_KEY === e.AOM_SECRET_KEY)
    throw new Error(
      'AOM_TWO_FACTOR_KEY must differ from AOM_SECRET_KEY: a separate key is the point of it (openssl rand -base64 48).',
    );
  if (e.NODE_ENV === 'production') {
    if (e.AOM_STEP_UP_WINDOW_SEC > STEP_UP_WINDOW_DEFAULT_SEC)
      throw new Error(
        `AOM_STEP_UP_WINDOW_SEC is at most ${STEP_UP_WINDOW_DEFAULT_SEC} in production (larger values are for tests and recordings only).`,
      );
    if (e.AOM_SUPER_ADMIN_IDLE_SEC > SUPER_ADMIN_IDLE_DEFAULT_SEC)
      throw new Error(
        `AOM_SUPER_ADMIN_IDLE_SEC is at most ${SUPER_ADMIN_IDLE_DEFAULT_SEC} in production (larger values are for tests and recordings only).`,
      );
  }
  const publicOrigin = e.AOM_PUBLIC_ORIGIN.replace(/\/+$/, '');
  const config: Omit<Config, 'env'> = {
    production: e.NODE_ENV === 'production',
    databaseUrl: e.DATABASE_URL,
    port: e.AOM_PORT,
    host: e.AOM_HOST,
    publicOrigin,
    extraOrigins: e.AOM_EXTRA_ORIGINS,
    copy: {
      domain: copyDomainOf(e.AOM_COPY_DOMAIN, publicOrigin, e.AOM_COPY_SCHEME),
      port: e.AOM_COPY_PORT,
      scheme: e.AOM_COPY_SCHEME,
      maxPipes: e.AOM_COPY_MAX_PIPES,
    },
    smtpUrl: e.AOM_SMTP_URL,
    mailFrom: e.AOM_MAIL_FROM,
    journeyMail: {
      on: e.AOM_JOURNEY_MAIL,
      ready: e.AOM_JOURNEY_MAIL && !!raw.AOM_SMTP_URL?.trim() && !!senderOf(e.AOM_MAIL_FROM),
      perRun: e.AOM_JOURNEY_MAIL_PER_RUN,
      perJourneyHour: e.AOM_JOURNEY_MAIL_PER_JOURNEY_HOUR,
      perOrgDay: e.AOM_JOURNEY_MAIL_PER_ORG_DAY,
      serverPerHour: e.AOM_JOURNEY_MAIL_SERVER_PER_HOUR,
      contactStuckDays: e.AOM_JOURNEY_CONTACT_STUCK_DAYS,
    },
    migrateOnBoot: e.AOM_MIGRATE_ON_BOOT,
    dataMigrations: e.AOM_DATA_MIGRATIONS,
    secretKey: e.AOM_SECRET_KEY,
    serveWeb: e.AOM_SERVE_WEB,
    webDist: e.AOM_WEB_DIST,
    mediaUrl: e.AOM_MEDIA_URL,
    mediaMaxConcurrentPerIp: e.AOM_MEDIA_MAX_CONCURRENT_PER_IP,
    mediaRatePerMin: e.AOM_MEDIA_RATE_PER_MIN,
    rateLimit: e.AOM_RATE_LIMIT,
    runStopTimeoutMin: e.AOM_RUN_STOP_TIMEOUT_MIN,
    trustProxy: parseTrustProxy(e.AOM_TRUST_PROXY),
    testClock: e.AOM_TEST_CLOCK,
    allowLocalRemotes: e.AOM_ALLOW_LOCAL_REMOTES,
    mockUi: e.AOM_MOCK_UI,
    noLeanTeam: e.AOM_NO_LEAN_TEAM,
    defaultWorkflow: e.AOM_DEFAULT_WORKFLOW,
    tourAutostart: e.AOM_TOUR_AUTOSTART,
    reporterSeconds: e.AOM_REPORTER_SECONDS,
    hygieneSchedule: e.AOM_HYGIENE_SCHEDULE,
    maxShiftsPerWorkstation: e.AOM_MAX_SHIFTS_PER_WORKSTATION,
    webhookAllowPrivate: e.AOM_WEBHOOK_ALLOW_PRIVATE,
    runnerReleaseDir: e.AOM_RUNNER_RELEASE_DIR || undefined,
    desktopReleaseDir: e.AOM_DESKTOP_RELEASE_DIR || undefined,
    supportEmail: e.AOM_SUPPORT_EMAIL || undefined,
    supportFrom: e.AOM_SUPPORT_FROM?.trim() || undefined,
    inbound: {
      provider: e.AOM_INBOUND_PROVIDER,
      domain: e.AOM_INBOUND_DOMAIN?.trim().toLowerCase().replace(/^@/, '') || undefined,
      secret: e.AOM_INBOUND_SECRET,
      maxMessageBytes: e.AOM_INBOUND_MAX_BYTES,
      ratePerHour: e.AOM_INBOUND_RATE_PER_HOUR,
      ratePerSenderPerHour: e.AOM_INBOUND_RATE_PER_SENDER_PER_HOUR,
      spamThreshold: e.AOM_INBOUND_SPAM_THRESHOLD,
    },
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    // Off without a key, whatever the switch says; with a key it is on unless switched off.
    assistantMode: e.ANTHROPIC_API_KEY ? (e.AOM_ASSISTANT ?? 'public') : 'off',
    assistantPublicDailyUsd: e.AOM_ASSISTANT_PUBLIC_DAILY_USD,
    personaChatRetentionDays: e.AOM_PERSONA_CHAT_RETENTION_DAYS,
    assistantModelPublic: e.AOM_ASSISTANT_MODEL_PUBLIC,
    blogDigest: e.AOM_BLOG_DIGEST,
    diagnosticsConsentForCustomers: e.AOM_DIAGNOSTICS_CONSENT_CUSTOMERS,
    weeklyBriefing: e.AOM_WEEKLY_BRIEFING,
    linkedinClientId: e.AOM_LINKEDIN_CLIENT_ID || undefined,
    linkedinClientSecret: e.AOM_LINKEDIN_CLIENT_SECRET || undefined,
    youtubeClientId: e.AOM_YOUTUBE_CLIENT_ID || undefined,
    youtubeClientSecret: e.AOM_YOUTUBE_CLIENT_SECRET || undefined,
    tiktokClientKey: e.AOM_TIKTOK_CLIENT_KEY || undefined,
    tiktokClientSecret: e.AOM_TIKTOK_CLIENT_SECRET || undefined,
    videoDir: e.AOM_VIDEO_DIR || '/data/video',
    videoMaxBytes: e.AOM_VIDEO_MAX_BYTES,
    videoRole: e.AOM_VIDEO_ROLE,
    videoWorkerToken: e.AOM_VIDEO_WORKER_TOKEN,
    videoWorkerPort: e.AOM_VIDEO_WORKER_PORT,
    videoPushUrl: e.AOM_VIDEO_PUSH_URL,
    videoEncodeThreads: e.AOM_VIDEO_ENCODE_THREADS,
    suiteJobTimeoutMinutes: e.AOM_SUITE_JOB_TIMEOUT_MINUTES,
    suiteJobBatchMinutes: e.AOM_SUITE_JOB_BATCH_MINUTES,
    projectGraphs: { enabled: e.AOM_PROJECT_GRAPHS },
    logLevel: e.LOG_LEVEL,
    storage: {
      writeTimeoutMs: e.AOM_STORAGE_WRITE_TIMEOUT_MS,
      maxFileBytes: e.AOM_STORAGE_MAX_FILE_BYTES,
      maxInFlight: e.AOM_STORAGE_MAX_IN_FLIGHT,
    },
    submissionView: {
      maxBytes: e.AOM_SUBMISSION_VIEW_MAX_BYTES,
      inlineMaxBytes: e.AOM_SUBMISSION_VIEW_INLINE_MAX_BYTES,
      perUserPerMinute: e.AOM_SUBMISSION_VIEW_PER_USER_PER_MIN,
    },
    publicForms: {
      powBits: e.AOM_FORMS_POW_BITS,
      minFillMs: e.AOM_FORMS_MIN_FILL_MS,
      sessionTtlMin: e.AOM_FORMS_SESSION_TTL_MIN,
      submissionTtlMin: e.AOM_FORMS_SUBMISSION_TTL_MIN,
      maxFiles: e.AOM_FORMS_MAX_FILES,
      maxSubmissionBytes: e.AOM_FORMS_MAX_SUBMISSION_BYTES,
      ipPerMin: e.AOM_FORMS_IP_PER_MIN,
      ipBurst: e.AOM_FORMS_IP_BURST,
      ipSubmitsPerHour: e.AOM_FORMS_IP_SUBMITS_PER_HOUR,
      ipSubmitBurst: e.AOM_FORMS_IP_SUBMIT_BURST,
      formSubmitsPerMin: e.AOM_FORMS_FORM_SUBMITS_PER_MIN,
      formSubmitBurst: e.AOM_FORMS_FORM_SUBMIT_BURST,
      offlineIpPerHour: e.AOM_FORMS_OFFLINE_IP_PER_HOUR,
      offlineIpBurst: e.AOM_FORMS_OFFLINE_IP_BURST,
      offlineFormPerHour: e.AOM_FORMS_OFFLINE_FORM_PER_HOUR,
      startsPerFormPerHour: e.AOM_FORMS_STARTS_PER_FORM_PER_HOUR,
      directUploads: e.AOM_FORMS_DIRECT_UPLOADS,
      offlineMaxOpen: e.AOM_FORMS_OFFLINE_MAX_OPEN,
      offlineHoldDays: e.AOM_FORMS_OFFLINE_HOLD_DAYS,
      offlineLinkDays: e.AOM_FORMS_OFFLINE_LINK_DAYS,
      offlineSettleSec: e.AOM_FORMS_OFFLINE_SETTLE_SEC,
    },
    relay: {
      maxBodyBytes: e.AOM_RELAY_MAX_BODY_BYTES,
      maxBodyBytesByKind: relayBodyLimits(e.AOM_RELAY_MAX_BODY_BYTES, e.AOM_RELAY_MAX_BODY_BYTES_BY_KIND),
      perMinute: e.AOM_RELAY_RATE_PER_MINUTE,
      burst: e.AOM_RELAY_RATE_BURST,
      timeoutMs: relayTimeouts(e.AOM_RELAY_TIMEOUT_MS, e.AOM_RELAY_TIMEOUTS),
      retryAfterSec: e.AOM_RELAY_RETRY_AFTER_SEC,
      maxInFlight: e.AOM_RELAY_MAX_IN_FLIGHT,
      retentionDays: e.AOM_RELAY_RETENTION_DAYS,
    },
    simulationHost: e.AOM_SIMULATION_HOST,
    simulationDir: e.AOM_SIMULATION_DIR?.trim() || join(tmpdir(), 'aom-simulation'),
    simulationRunnerBin: e.AOM_SIMULATION_RUNNER_BIN?.trim() || undefined,
    simulationServerUrl: e.AOM_SIMULATION_SERVER_URL?.trim() || undefined,
    secureCookies: publicOrigin.startsWith('https://'),
    push: (() => {
      const publicKey = e.AOM_VAPID_PUBLIC_KEY?.trim() || undefined;
      const privateKey = e.AOM_VAPID_PRIVATE_KEY?.trim() || undefined;
      const subject = e.AOM_VAPID_SUBJECT?.trim() || undefined;
      const valid = !!subject && /^(mailto:[^@\s]+@[^@\s]+|https:\/\/\S+)$/.test(subject);
      return {
        enabled: !!publicKey && !!privateKey && valid,
        publicKey,
        privateKey,
        subject,
        offlineGraceSeconds: e.AOM_PUSH_OFFLINE_GRACE_SECONDS,
        adviceWaitSeconds: e.AOM_PUSH_ADVICE_WAIT_SECONDS,
      };
    })(),
    twoFactorKey: e.AOM_TWO_FACTOR_KEY,
    loginLockout: e.AOM_LOGIN_LOCKOUT,
    signinNotices: e.AOM_SIGNIN_NOTICES,
    invites: {
      perOrgHour: e.AOM_INVITE_PER_ORG_HOUR,
      perActorDay: e.AOM_INVITE_PER_ACTOR_DAY,
      pendingMax: e.AOM_INVITE_PENDING_MAX,
    },
    stepUpWindowSec: e.AOM_STEP_UP_WINDOW_SEC,
    superAdminIdleSec: e.AOM_SUPER_ADMIN_IDLE_SEC,
    securityDefaults: {
      requireSignedRunners: e.AOM_REQUIRE_SIGNED_RUNNERS,
      enforceTwoFactor: e.AOM_ENFORCE_TWO_FACTOR,
      refuseLegacyTwoFactor: e.AOM_REFUSE_LEGACY_TWO_FACTOR,
    },
    runnerReleasePubkey: parseRunnerReleasePubkey(e.AOM_RUNNER_RELEASE_PUBKEY),
    platformTeam: { orgId: e.AOM_PLATFORM_TEAM_ORG_ID, projectId: e.AOM_PLATFORM_TEAM_PROJECT_ID },
  };
  return withEnv(config, env);
}

/** Attaches the environment as a non-enumerable property (R13): `JSON.stringify`, pino and `{...config}` never copy it. */
function withEnv(config: Omit<Config, 'env'>, env: Record<string, string | undefined>): Config {
  return Object.defineProperty(config, 'env', {
    value: Object.freeze({ ...env }),
    enumerable: false,
    writable: false,
  }) as Config;
}

/** A copy of the config with some fields changed that keeps the (non-enumerable) environment. Use instead of `{...config}`. */
export function withConfig(config: Config, changes: Partial<Omit<Config, 'env'>>): Config {
  // `{...config}` leaves the non-enumerable `env` out by itself
  return withEnv({ ...config, ...changes }, { ...config.env });
}
