import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { bedrockSourceOf } from '@aom/shared';
import { execa } from 'execa';
import { onPath } from '../browser/status.ts';
import { redactSecrets, registerSecret, unregisterSecret } from '../secrets/redact.ts';
import { signV4 } from '../storage/s3-sign.ts';
import type { FetchFn } from './google-sa.ts';
import type { BackendConfig } from './store.ts';

/**
 * GWP-561: AWS credentials the runner gets on the host, outside every box, for the Bedrock route: from a named AWS profile of
 * the runner's user (through the AWS CLI, which covers static keys, SSO, assume-role chains and credential_process), or by
 * assuming a role with the stored key pair (one signed STS call). The temporary keys are cached in runner memory and fetched
 * again before they expire.
 */
export interface AwsKeys {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** A credential the runner could not get. Its message is fixed text plus the source label: never a key or token. */
export class AwsCredentialError extends Error {}

export interface AwsCredentialSource {
  /** For messages: "AWS profile 'dev'", "IAM role arn:aws:iam::123456789012:role/bedrock". */
  label: string;
  /** Valid keys; fetches when none is cached or the cached ones expire within the margin. One fetch in flight. */
  credentials(): Promise<AwsKeys>;
  /** Forget the cache (AWS said the token expired): the next call fetches. */
  invalidate(): void;
}

export interface CachedAwsOptions {
  now?: () => number;
  /** Fetch again this long before the keys expire (default 5 minutes). */
  marginMs?: number;
  /** How long keys without an expiry are kept (default 15 minutes), so a rotated profile key is picked up. */
  staticTtlMs?: number;
  /** Sees each new key set and the one it replaces (for the redaction registry). */
  onKeys?: (k: AwsKeys, old?: AwsKeys) => void;
}

/** The redaction hook of every source: the new keys are registered, the replaced ones unregistered. */
export function redactAwsKeys(k: AwsKeys, old?: AwsKeys): void {
  for (const v of [k.accessKeyId, k.secretAccessKey, k.sessionToken]) if (v) registerSecret(v);
  if (!old) return;
  const keep = new Set([k.accessKeyId, k.secretAccessKey, k.sessionToken]);
  for (const v of [old.accessKeyId, old.secretAccessKey, old.sessionToken])
    if (v && !keep.has(v)) unregisterSecret(v);
}

/**
 * The cache, as googleTokenSource's: lazy (no timer, so it stays right after the computer sleeps), one fetch in flight shared
 * by concurrent callers, a failure not cached (the next call retries). Keys that come back already within the margin are used
 * and kept for at most a minute (never past 30 s before they expire), so the source is not asked on every request.
 */
export function cachedAwsSource(
  label: string,
  fetchKeys: () => Promise<{ keys: AwsKeys; expiresAt?: number }>,
  o: CachedAwsOptions = {},
): AwsCredentialSource {
  const now = o.now ?? (() => Date.now());
  const margin = o.marginMs ?? 5 * 60_000;
  const staticTtl = o.staticTtlMs ?? 15 * 60_000;
  let cached: { keys: AwsKeys; until: number } | undefined;
  // the last keys handed out, kept past `invalidate` so the redaction hook can unregister them when they are replaced
  let last: AwsKeys | undefined;
  let pending: Promise<AwsKeys> | undefined;
  const fetchNow = async (): Promise<AwsKeys> => {
    const got = await fetchKeys();
    const t = now();
    let until = got.expiresAt === undefined ? t + staticTtl : got.expiresAt - margin;
    if (got.expiresAt !== undefined && until <= t) until = Math.min(got.expiresAt - 30_000, t + 60_000);
    const old = last;
    cached = { keys: got.keys, until };
    last = got.keys;
    if (o.onKeys && old?.secretAccessKey !== got.keys.secretAccessKey) o.onKeys(got.keys, old);
    return got.keys;
  };
  return {
    label,
    credentials: () => {
      if (cached && now() < cached.until) return Promise.resolve(cached.keys);
      if (!pending)
        pending = fetchNow().finally(() => {
          pending = undefined;
        });
      return pending;
    },
    invalidate: () => {
      cached = undefined;
    },
  };
}

/** Runs a program with an argv array (no shell). `notFound`: the program does not exist. */
export type RunCli = (
  file: string,
  args: string[],
  o: { env: Record<string, string>; timeoutMs: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean; notFound?: boolean }>;

/** The production RunCli: execa with exactly the given env (nothing of the runner's own env is inherited). */
export const execaRun: RunCli = async (file, args, o) => {
  try {
    const r = await execa(file, args, {
      env: o.env,
      extendEnv: false,
      reject: false,
      stdin: 'ignore',
      timeout: o.timeoutMs,
    });
    if (r.failed && (r as { code?: string }).code === 'ENOENT')
      return { exitCode: -1, stdout: '', stderr: '', notFound: true };
    return {
      exitCode: r.exitCode ?? -1,
      stdout: String(r.stdout ?? ''),
      stderr: String(r.stderr ?? ''),
      ...(r.timedOut ? { timedOut: true } : {}),
    };
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT')
      return { exitCode: -1, stdout: '', stderr: '', notFound: true };
    return { exitCode: -1, stdout: '', stderr: '' };
  }
};

/** Where the runner looks for the AWS CLI: its PATH, then the usual install places. */
export function findAwsCli(
  path = process.env.PATH ?? '',
  exists: (p: string) => boolean = (p) => existsSync(p),
): string {
  const hit = onPath('aws', path, (p) => exists(String(p)));
  if (hit) return hit;
  for (const p of ['/usr/local/bin/aws', '/opt/homebrew/bin/aws']) if (exists(p)) return p;
  return 'aws';
}

/**
 * The env the AWS CLI runs with: only what it needs to find its config and caches. Never a key or `AWS_PROFILE` (the
 * `--profile` argument decides), never the runner's other secrets.
 */
export function awsCliEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    AWS_PAGER: '',
    AWS_CLI_AUTO_PROMPT: 'off',
  };
  if (env.HOME) out.HOME = env.HOME;
  for (const [k, v] of Object.entries(env))
    if (
      v !== undefined &&
      (k === 'AWS_CONFIG_FILE' || k === 'AWS_SHARED_CREDENTIALS_FILE' || k.startsWith('AWS_SSO_'))
    )
      out[k] = v;
  return out;
}

const CLI_TIMEOUT_MS = 30_000;

/** The first stderr line, redacted, on one line and at most 200 characters. */
const firstLine = (stderr: string): string =>
  redactSecrets(
    stderr
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? '',
  ).slice(0, 200);

/** The fixed text (after the label) of a failed `aws configure export-credentials` run. Never quotes stdout. */
export function classifyAwsCliFailure(
  profile: string,
  r: { exitCode: number; stderr: string; timedOut?: boolean; notFound?: boolean },
): string {
  if (r.notFound)
    return "the AWS CLI v2 is not installed for the runner's user: install it (2.9 or later), or enter an access key instead";
  if (r.timedOut) return 'the AWS CLI did not answer within 30 seconds';
  const e = r.stderr.toLowerCase();
  if (e.includes('invalid choice') || (e.includes('export-credentials') && e.includes('usage')))
    return 'the AWS CLI is older than 2.9 and cannot export credentials: update it';
  if (e.includes('could not be found') && e.includes('profile'))
    return `the profile is not in the runner user's AWS config (~/.aws/config): add it with \`aws configure sso --profile ${profile}\` or fix the name under Settings > AI accounts > Model keys`;
  if (
    e.includes('unauthorizedssotokenerror') ||
    e.includes('token has expired') ||
    (e.includes('sso session') && e.includes('expired')) ||
    e.includes('aws sso login')
  )
    return `the AWS SSO login has expired: run \`aws sso login --profile ${profile}\` on this workstation as the runner's user`;
  if (e.includes('accessdenied') && e.includes('assumerole'))
    return "AWS refused to let the profile assume its role: check the role's trust policy and the caller's sts:AssumeRole permission";
  if (e.includes('unable to locate credentials'))
    return `the profile gives no credentials: check it with \`aws sts get-caller-identity --profile ${profile}\``;
  const line = firstLine(r.stderr);
  return `the AWS CLI could not get credentials (exit ${r.exitCode})${line ? `: ${line}` : ''}`;
}

/** The keys of the CLI's credential_process JSON, or null when it is not usable. */
export function parseProcessCredentials(stdout: string): { keys: AwsKeys; expiresAt?: number } | null {
  let j: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    j = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (j.Version !== 1) return null;
  const str = (k: string): string | undefined =>
    typeof j[k] === 'string' && (j[k] as string).trim() ? (j[k] as string).trim() : undefined;
  const accessKeyId = str('AccessKeyId');
  const secretAccessKey = str('SecretAccessKey');
  if (!accessKeyId || !secretAccessKey) return null;
  if (j.SessionToken !== undefined && j.SessionToken !== null && typeof j.SessionToken !== 'string')
    return null;
  const sessionToken = str('SessionToken');
  let expiresAt: number | undefined;
  if (j.Expiration !== undefined && j.Expiration !== null) {
    if (typeof j.Expiration !== 'string') return null;
    expiresAt = Date.parse(j.Expiration);
    if (!Number.isFinite(expiresAt)) return null;
  }
  return {
    keys: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export const profileLabel = (profile: string): string => `AWS profile '${profile}'`;

/**
 * A named AWS profile of the runner's user, resolved by `aws configure export-credentials --profile <p> --format process`
 * (AWS CLI v2.9+) as a child of the runner, with an argv array, a minimal env and a 30-second limit.
 */
export function awsProfileSource(
  profile: string,
  run: RunCli = execaRun,
  o: CachedAwsOptions & { cli?: string; env?: NodeJS.ProcessEnv } = {},
): AwsCredentialSource {
  const label = profileLabel(profile);
  if (profile.startsWith('-')) throw new AwsCredentialError('the AWS profile name looks wrong');
  return cachedAwsSource(
    label,
    async () => {
      const r = await run(
        o.cli ?? findAwsCli(),
        ['configure', 'export-credentials', '--profile', profile, '--format', 'process'],
        { env: awsCliEnv(o.env), timeoutMs: CLI_TIMEOUT_MS },
      );
      if (r.notFound || r.timedOut || r.exitCode !== 0)
        throw new AwsCredentialError(classifyAwsCliFailure(profile, r));
      const got = parseProcessCredentials(r.stdout);
      if (!got) throw new AwsCredentialError('the AWS CLI returned no usable credentials');
      return got;
    },
    { onKeys: redactAwsKeys, ...o },
  );
}

/** The text of one element inside `<Credentials>` of an STS response (a fixed AWS document: no XML library needed). */
const xmlField = (xml: string, name: string): string | undefined =>
  new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1]?.trim();

/** A RoleSessionName from the session ref: `aom-runner-<ref>`, cut to STS's characters and length. */
export function roleSessionName(ref: string | undefined): string {
  const tail = (ref ?? '').replace(/[^\w+=,.@-]/g, '-');
  return `aom-runner-${tail || 'session'}`.slice(0, 64);
}

/** The fixed text (after the label) of a refused STS AssumeRole. */
export function classifyStsFailure(status: number, body: string): string {
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1]?.trim() ?? '';
  if (code === 'AccessDenied')
    return "AWS refused AssumeRole: check the role's trust policy (and external id) and that the access key may call sts:AssumeRole on it";
  if (code === 'InvalidClientTokenId' || code === 'SignatureDoesNotMatch')
    return 'AWS STS refused the stored access key: enter a valid key under Settings > AI accounts > Model keys';
  if (code.startsWith('ExpiredToken'))
    return 'the stored session token of the base key has expired: enter a long-lived key or a fresh session token';
  return `AWS STS refused the request (status ${status})`;
}

export const roleLabel = (roleArn: string): string => `IAM role ${roleArn}`;

/**
 * A role the runner assumes with the stored key pair: one `AssumeRole` call to `https://sts.<region>.amazonaws.com/`, signed
 * with SigV4 (service `sts`). `stsUrl` (tests only, with `allowStsUrl`) points it at a local fake.
 */
export function awsAssumeRoleSource(
  base: AwsKeys,
  roleArn: string,
  region: string,
  fetch: FetchFn,
  o: CachedAwsOptions & {
    externalId?: string;
    sessionRef?: string;
    stsUrl?: string;
    allowStsUrl?: boolean;
    clock?: () => Date;
  } = {},
): AwsCredentialSource {
  if (!/^[a-z0-9-]+$/.test(region)) throw new AwsCredentialError('the AWS region is not valid');
  const url = o.allowStsUrl && o.stsUrl ? o.stsUrl : `https://sts.${region}.amazonaws.com/`;
  return cachedAwsSource(
    roleLabel(roleArn),
    async () => {
      const u = new URL(url);
      const body = new URLSearchParams({
        Action: 'AssumeRole',
        Version: '2011-06-15',
        RoleArn: roleArn,
        RoleSessionName: roleSessionName(o.sessionRef),
        DurationSeconds: '3600',
        ...(o.externalId ? { ExternalId: o.externalId } : {}),
      }).toString();
      const headers = { 'content-type': 'application/x-www-form-urlencoded' };
      const signed = signV4({
        method: 'POST',
        host: u.host,
        path: u.pathname || '/',
        payloadHash: createHash('sha256').update(body).digest('hex'),
        region,
        service: 'sts',
        accessKeyId: base.accessKeyId,
        secretAccessKey: base.secretAccessKey,
        ...(base.sessionToken ? { sessionToken: base.sessionToken } : {}),
        headers,
        now: o.clock ? o.clock() : new Date(),
      });
      // fetch sets the same Host itself
      const { host: _host, ...send } = signed;
      let res: Response;
      let text: string;
      try {
        res = await fetch(url, { method: 'POST', headers: send, body });
        text = await res.text();
      } catch {
        throw new AwsCredentialError('AWS STS could not be reached');
      }
      if (!res.ok) throw new AwsCredentialError(classifyStsFailure(res.status, text));
      const creds = /<Credentials>([\s\S]*?)<\/Credentials>/.exec(text)?.[1] ?? '';
      const accessKeyId = xmlField(creds, 'AccessKeyId');
      const secretAccessKey = xmlField(creds, 'SecretAccessKey');
      const sessionToken = xmlField(creds, 'SessionToken');
      const exp = Date.parse(xmlField(creds, 'Expiration') ?? '');
      if (!accessKeyId || !secretAccessKey || !sessionToken || !Number.isFinite(exp))
        throw new AwsCredentialError(`AWS STS refused the request (status ${res.status})`);
      return { keys: { accessKeyId, secretAccessKey, sessionToken }, expiresAt: exp };
    },
    { onKeys: redactAwsKeys, ...o },
  );
}

/** The test hooks of the sources (never set by production callers). */
export interface AwsSourceDeps {
  sessionRef?: string;
  fetch?: FetchFn;
  run?: RunCli;
  allowStsUrl?: boolean;
  stsUrl?: string;
  now?: () => number;
  clock?: () => Date;
  cli?: string;
}

/**
 * The renewing source of a stored Bedrock credential, or null when it uses its keys as they are (today's path). A role needs
 * the stored key pair as its base.
 */
export function bedrockCredentialSource(
  cfg: BackendConfig,
  deps: AwsSourceDeps = {},
): AwsCredentialSource | null {
  const src = bedrockSourceOf(cfg.fields);
  const timing = { ...(deps.now ? { now: deps.now } : {}) };
  if (src.kind === 'profile')
    return awsProfileSource(src.profile, deps.run ?? execaRun, {
      ...timing,
      ...(deps.cli ? { cli: deps.cli } : {}),
    });
  if (src.kind === 'role') {
    const f = (k: string): string => (cfg.fields[k] ?? '').trim();
    if (!f('accessKeyId') || !f('secretAccessKey'))
      throw new AwsCredentialError(`${roleLabel(src.roleArn)}: assuming a role needs an AWS access key`);
    return awsAssumeRoleSource(
      {
        accessKeyId: f('accessKeyId'),
        secretAccessKey: f('secretAccessKey'),
        ...(f('sessionToken') ? { sessionToken: f('sessionToken') } : {}),
      },
      src.roleArn,
      f('region'),
      deps.fetch ?? ((u, i) => fetch(u, i)),
      {
        ...timing,
        ...(src.externalId ? { externalId: src.externalId } : {}),
        ...(deps.sessionRef ? { sessionRef: deps.sessionRef } : {}),
        ...(deps.allowStsUrl ? { allowStsUrl: true } : {}),
        ...(deps.stsUrl ? { stsUrl: deps.stsUrl } : {}),
        ...(deps.clock ? { clock: deps.clock } : {}),
      },
    );
  }
  return null;
}
