import {
  APP_ERROR_TEXT,
  CommandPayloadSchemas,
  type ForgeKind,
  normalizeRemoteUrl,
  type PostAsAppIdentity,
  type PostAsPlan,
  postAsFor,
} from '@aom/shared';
import { type AccessCheckBroker, appAccessToken, appRenewToken } from '../apps/access-check.ts';
import { AppTokenError } from '../apps/types.ts';
import { AppIdentityError, appIdentityWire, appReason, repoNameOf } from '../git/identity.ts';
import type { AppRepoRoot } from './app-repos.ts';
import { isHttps } from './http.ts';
import { gitAuthFor } from './index.ts';
import type { AppActor, ForgeEnv, GitAuth } from './types.ts';

export type { AppActor } from './types.ts';

/** The part of this runner's broker an actor needs (`AppTokenBroker` satisfies it). */
export type AppTokenSource = AccessCheckBroker;

/**
 * The credentials one payload or shift acts with. Without an app plan this is exactly today's: the base forge env and
 * `gitAuthFor`. With one, every repository whose plan entry has `source: 'app'` pushes, fetches and calls `gh` with a
 * fresh installation token per process; any other repository keeps today's credentials.
 */
export interface ActorScope {
  forgeEnv: ForgeEnv;
  auth: (url: string, forge?: ForgeKind | null) => Promise<GitAuth>;
  /** The actor for one remote URL (null = today's credentials). */
  actorFor(url: string): AppActor | null;
  /** Drops `rejected` (a token GitHub refused for a push to `url`) so the next `auth` mints a new one. No-op without an app. */
  renew?(url: string, rejected: string): Promise<void>;
}

const SSH_REASON = (host: string, repo: string): string =>
  `The repository's origin uses SSH; an app can push over HTTPS only. Change the remote to https://${host}/${repo}.git.`;

function wrapMint(app: PostAsAppIdentity, err: unknown): AppIdentityError {
  const mint =
    err instanceof AppTokenError
      ? {
          code: err.code,
          message: err.message,
          ...(err.opts.status !== undefined ? { status: err.opts.status } : {}),
        }
      : undefined;
  return new AppIdentityError(app, appReason(err), undefined, mint);
}

function actorOf(
  app: PostAsAppIdentity,
  remoteUrlNormalized: string,
  broker: AppTokenSource | null,
): AppActor {
  const repoName = repoNameOf(remoteUrlNormalized).toLowerCase();
  return {
    app,
    repoName,
    token: async () => {
      if (!broker) throw new AppIdentityError(app, APP_ERROR_TEXT.installation_not_found);
      try {
        return await appAccessToken(broker, app, repoName);
      } catch (err) {
        throw wrapMint(app, err);
      }
    },
    renew: async (rejected) => {
      if (!broker) throw new AppIdentityError(app, APP_ERROR_TEXT.installation_not_found);
      try {
        await appRenewToken(broker, app, repoName, rejected);
      } catch (err) {
        throw wrapMint(app, err);
      }
    },
  };
}

export function actorScope(
  base: ForgeEnv,
  broker: AppTokenSource | null,
  plan?: PostAsPlan | null,
  tripwire?: AppRepoRoot | null,
): ActorScope {
  if (tripwire && plan)
    for (const e of plan.repos)
      tripwire.set(
        e.remoteUrlNormalized,
        e.source === 'app' && e.app ? { integrationId: e.app.integrationId, label: e.app.label } : null,
      );
  const appEntries = plan?.repos.filter((e) => e.source === 'app') ?? [];
  if (!plan || appEntries.length === 0)
    return {
      forgeEnv: base,
      auth: (u, f) => gitAuthFor(base, u, f),
      actorFor: () => null,
      renew: async () => undefined,
    };

  const byNormalized = (normalized: string): AppActor | null => {
    const e = postAsFor(plan, normalized);
    if (e?.source !== 'app') return null;
    if (!e.app)
      return actorOf(
        {
          integrationId: '',
          provider: 'github-app',
          label: 'unknown app',
          botName: '',
          botEmail: '',
          instance: '',
          host: '',
        },
        normalized,
        null,
      );
    return actorOf(e.app, normalized, broker);
  };
  const actorFor = (url: string): AppActor | null => byNormalized(normalizeRemoteUrl(url));
  const forgeEnv: ForgeEnv = {
    ...base,
    app: (host, fullName) => byNormalized(`${host}/${fullName}`.toLowerCase()),
  };
  return {
    forgeEnv,
    actorFor,
    renew: async (url, rejected) => {
      await actorFor(url)?.renew?.(rejected);
    },
    auth: async (url, forge) => {
      const actor = actorFor(url);
      if (actor) assertAppTransport(actor, url);
      return gitAuthFor(forgeEnv, url, forge);
    },
  };
}

/**
 * The repositories a payload acts on: its own `remoteUrlNormalized` and its worktree's. Reference repositories
 * (`readRepos`, `localReadRepos`) and anything nested deeper are only read, so they never release an entry. Used only
 * to keep the push tripwire in step with the server's current plan.
 */
export function payloadRepoUrls(payload: unknown): string[] {
  if (payload === null || typeof payload !== 'object') return [];
  const out = new Set<string>();
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v) out.add(v.toLowerCase());
  };
  const p = payload as { remoteUrlNormalized?: unknown; worktree?: unknown };
  add(p.remoteUrlNormalized);
  if (p.worktree !== null && typeof p.worktree === 'object')
    add((p.worktree as { remoteUrlNormalized?: unknown }).remoteUrlNormalized);
  return [...out];
}

/**
 * Whether a command's payload can carry a post-as plan (its schema has a `postAs` field). Only for those does a
 * missing plan mean "no app selected"; every other command says nothing about the plan and releases nothing.
 */
export function commandCarriesPlan(command: string): boolean {
  if (!Object.hasOwn(CommandPayloadSchemas, command)) return false;
  const schema = (CommandPayloadSchemas as Record<string, unknown>)[command];
  const shape = (schema as { shape?: unknown } | undefined)?.shape;
  return shape !== null && typeof shape === 'object' && Object.hasOwn(shape, 'postAs');
}

/**
 * Drops the tripwire entry of every repository a payload acts on that its plan does not put on an app. Only a payload
 * that carries a plan releases anything: the server sends `post-as:2` runners an explicit plan on every plan-carrying
 * command (the empty plan when the owner deselected the app), so a missing plan never means "no app".
 */
export function releaseUncoveredRepos(
  tripwire: AppRepoRoot | null | undefined,
  plan: PostAsPlan | null | undefined,
  urls: ReadonlyArray<string>,
): void {
  if (!tripwire || !plan) return;
  for (const url of urls) {
    const e = postAsFor(plan, url);
    if (e?.source === 'app' && e.app) continue;
    tripwire.set(url, null);
  }
}

/** The repositories a DevOps shift acts on: every repository of its plan (it spans the workstation's projects). */
export function devopsRepoUrls(plan: PostAsPlan | null | undefined): string[] {
  return [...new Set((plan?.repos ?? []).map((e) => e.remoteUrlNormalized.toLowerCase()))];
}

/**
 * The refusal of a plan-carrying command or shift that arrived without `postAs` for a repository registered as an app
 * repository under this runner root: it is never run as the owner and never releases the entry (an older server, or a
 * server bug). Null when nothing registered is touched (a project without an app: today's behaviour).
 */
export function missingPlanRefusal(
  tripwire: AppRepoRoot | null | undefined,
  operation: string,
  urls: ReadonlyArray<string>,
): string | null {
  if (!tripwire) return null;
  for (const url of urls) {
    const hit = tripwire.get(url);
    if (!hit) continue;
    const err = new AppIdentityError(
      { label: hit.label, integrationId: hit.integrationId },
      'the request arrived without the app identity.',
      { operation, repo: repoNameOf(url) },
    );
    return appIdentityWire(err);
  }
  return null;
}

/** An app repository whose remote is not https fails closed (a GitHub App has no ssh identity). */
export function assertAppTransport(actor: AppActor | null, url: string): void {
  if (!actor || isHttps(url)) return;
  const host = actor.app.host || normalizeRemoteUrl(url).split('/')[0] || 'github.com';
  throw new AppIdentityError(actor.app, SSH_REASON(host, actor.repoName));
}

/** The ssh check for a clone's origin at shift or command start, before any bot commit is made. */
export function checkAppOrigin(scope: ActorScope, url: string | null | undefined): void {
  if (!url) return;
  assertAppTransport(scope.actorFor(url), url);
}

/** {@link checkAppOrigin} as a wire error (`app_identity_failed: ...`), or null when the origin is fine. */
export function appOriginRefusal(scope: ActorScope, url: string | null | undefined): string | null {
  try {
    checkAppOrigin(scope, url);
    return null;
  } catch (err) {
    if (err instanceof AppIdentityError) return appIdentityWire(err);
    throw err;
  }
}
