import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  type OfficeReason,
  OfficeReasonSchema,
  PAIRING_LINK_TOKEN_PATTERN,
  type PairingLinkRefusal,
  PairingLinkRefusalSchema,
  type RunnerPairResponse,
  RunnerPairResponseSchema,
} from '@aom/shared';
import { z } from 'zod';
import { loadConfig } from './config.ts';
import {
  handRunCa,
  type InstanceCa,
  serverFetch,
  type UnreachableReason,
  unreachableReason,
  unreachableWords,
} from './health/instance-ca.ts';
import {
  type AddPairingResult,
  addPairing,
  entryConfigPath,
  entryDir,
  loadIndex,
  normalizeServerUrl,
  type PairingEntry,
} from './pairings.ts';
import { runnerPaths } from './paths.ts';
import { detectServiceMode } from './update/apply.ts';
import { detectLayout } from './update/layout.ts';

/**
 * `guildwise-runner pair` against the server (UAT 1.10.0 finding 5). A machine already paired with this server proves its
 * current workstation (id and runner token) so a fresh link from the same account re-links that SAME workstation: its
 * agents, DevOps engineer, switches and the local DevOps grant stay. When the server refuses the re-link (the link is
 * from another account, or the old workstation is gone) nothing is changed here and `RelinkRefusedError` says what a new
 * workstation would mean; only `newWorkstation` (the person's explicit yes) pairs as a new one.
 */
export class RelinkRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: 'other_account' | 'gone' | string,
    readonly workstationName?: string,
  ) {
    super(message);
    this.name = 'RelinkRefusedError';
  }
}

/** The server refused a desktop download link's token (`401 pairing_link_refused`): used, expired or unknown. */
export class PairingLinkRefusedError extends Error {
  constructor(readonly reason: PairingLinkRefusal) {
    super(`the server refused the download link (${reason})`);
    this.name = 'PairingLinkRefusedError';
  }
}

/** The server accepts only signed runners and this one did not prove it (`403 signed_runner_required`). */
export class SignedRunnerRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignedRunnerRequiredError';
  }
}

/** How long the pair request may take before it counts as unanswered. */
export const PAIR_TIMEOUT_MS = 30_000;

/**
 * The Guildwise server could not be reached (network, name, certificate or timeout). Its message names the server and the
 * reason in plain words and says that nothing was changed; it never holds the code, a token or the request body.
 */
export class ServerUnreachableError extends Error {
  constructor(
    readonly server: string,
    readonly reason: UnreachableReason,
    words: string,
    /** What can still be used, for the last sentence ('the pairing code', 'the download link'), or nothing. */
    stillUsable: string | undefined,
    options?: { cause?: unknown },
  ) {
    super(
      `Could not reach ${server}: ${words}. Nothing was changed on this computer${
        stillUsable ? `, and ${stillUsable} can still be used` : ''
      }.`,
      options,
    );
    this.name = 'ServerUnreachableError';
  }
}

/**
 * A POST of JSON to the Guildwise server with the instance CA for this request only and a time limit. A request that
 * gets no answer throws `ServerUnreachableError` (the answer's status and text are returned as they are).
 */
export async function postToServer(o: {
  /** The server as the person gave it: named in the error. */
  server: string;
  /** The full address of the request. */
  url: string;
  body: unknown;
  fetch?: typeof fetch;
  instanceCa?: () => InstanceCa;
  stillUsable?: string;
}): Promise<{ status: number; ok: boolean; text: string }> {
  // an injected fetch (tests) is used as it is: no instance CA is looked up for it
  const { ca, pem } = o.fetch ? { ca: undefined, pem: undefined } : handRunCa(o.instanceCa);
  const sf = o.fetch ? { fetch: o.fetch, close: async () => undefined } : serverFetch(pem);
  try {
    const res = await sf.fetch(o.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(o.body),
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } catch (err) {
    const reason = unreachableReason(err);
    let origin = o.server;
    try {
      origin = new URL(normalizeServerUrl(o.server)).origin;
    } catch {
      // named as given
    }
    throw new ServerUnreachableError(origin, reason, unreachableWords(reason, ca), o.stillUsable, {
      cause: err,
    });
  } finally {
    await sf.close();
  }
}

/**
 * The last line after a successful pair. Where the Guildwise app already runs as a service it picks the pairing up by
 * itself (it clones by itself too), so nothing else is asked; otherwise the steps to add code folders and start it.
 */
export function pairNextStep(o: {
  office: boolean;
  serviceRuns: boolean;
  cmd: (sub: string) => string;
}): string {
  if (o.serviceRuns)
    return 'The Guildwise app runs as a service on this computer: it connects by itself within a minute. Nothing else to do here.';
  return o.office
    ? `Office work only: business agents on an AI API key, no files and no shell. Next: \`${o.cmd('start')}\`, then enter the key on the page it opens.`
    : `Next: \`${o.cmd('repos add <path>')}\` for your code folders, then \`${o.cmd('start')}\`.`;
}

/**
 * Whether the Guildwise app runs as a service here and picks a new pairing up by itself: an install the installer set up
 * under systemd or launchd (they start it again within seconds), or a runner of a pairing of `root` that is alive now
 * (`alive` judges its status file). A `background` install alone does not count: nothing starts that runner again.
 */
export function serviceRunsHere(
  root: string,
  alive: (statusFile: string) => boolean,
  entryFile: string | undefined = process.argv[1],
): boolean {
  const layout = detectLayout(entryFile);
  // {}: the shell's environment says nothing about the service
  const mode = layout ? detectServiceMode(layout, {}) : null;
  if (mode === 'systemd' || mode === 'launchd') return true;
  try {
    return loadIndex(root).pairings.some((e) => alive(runnerPaths(entryDir(root, e)).status));
  } catch {
    return false;
  }
}

/** The pair request's office fields (`mode`, `officeReason`); nothing for a full pairing, so older servers see no change. */
export function officePairFields(office?: { reason?: OfficeReason }): {
  mode?: 'office';
  officeReason?: OfficeReason;
} {
  return office ? { mode: 'office', ...(office.reason ? { officeReason: office.reason } : {}) } : {};
}

/** Reads `--office` and `--office-reason` of `pair`: undefined for a full pairing; a reason without `--office` is refused. */
export function parseOfficeFlags(o: {
  office?: boolean;
  officeReason?: string;
}): { reason?: OfficeReason } | undefined {
  if (!o.office) {
    if (o.officeReason) throw new Error('--office-reason needs --office');
    return undefined;
  }
  if (o.officeReason === undefined) return {};
  const r = OfficeReasonSchema.safeParse(o.officeReason);
  if (!r.success) throw new Error(`--office-reason must be one of ${OfficeReasonSchema.options.join(', ')}`);
  return { reason: r.data };
}

/**
 * What `pair` pairs with: the typed `--code`, or a download link's token read from stdin (`--link-token-stdin`, used by
 * the desktop app's office setup on Windows so the token is never on a command line or in the environment). Exactly
 * one. The token is checked against its pattern and never repeated in an error.
 */
export async function pairCredential(
  o: { code?: string; linkTokenStdin?: boolean },
  readLine: () => Promise<string>,
): Promise<{ code: string } | { linkToken: string }> {
  if (o.linkTokenStdin) {
    if (o.code) throw new Error('Use --code or --link-token-stdin, not both.');
    const token = (await readLine()).trim();
    if (!PAIRING_LINK_TOKEN_PATTERN.test(token))
      throw new Error('stdin did not hold a download link token (gwpl_...).');
    return { linkToken: token };
  }
  if (!o.code) throw new Error('Pass --code <code>, or --link-token-stdin with the token on stdin.');
  return { code: o.code };
}

/** What a new workstation means, in the words the installer and the CLI show before asking. */
export const NEW_WORKSTATION_CONSEQUENCES =
  "A NEW computer is added in Guildwise: it gets its own new DevOps engineer with every DevOps switch off, and this computer's DevOps grant has to be given again. The old computer entry stops working on this computer; when you unlink it on the Computers page its DevOps engineer is retired.";

export interface PairInput {
  root: string;
  server: string;
  /** The typed code, when pairing by code (the credential itself travels in `body`). */
  code?: string;
  name: string;
  body: Record<string, unknown>;
  mock?: boolean;
  newWorkstation?: boolean;
  /** Test seam: the fetch for the request (as given, no instance CA, no time limit of its own besides the request's). */
  fetch?: typeof fetch;
  /** The instance CA of this computer (default: `loadInstanceCa`); used only when `fetch` is not given. */
  instanceCa?: () => InstanceCa;
  /** Office work only: told to the server in the body and written to the config. */
  office?: { reason?: OfficeReason };
  /**
   * A pairing proof handed over from outside this data directory (`pair --previous-file`): the Windows installer's upgrade
   * from office work only passes the native runner's workstation so the Linux runner re-links that SAME workstation. Used
   * only when this data directory proves no workstation of its own; the file is deleted once read.
   */
  previousFile?: string;
}

export interface PairOutput {
  paired: RunnerPairResponse;
  added: AddPairingResult;
  /** The pairing whose workstation the request proved (absent: a first pairing with this server). */
  previous?: PairingEntry;
}

/** The pairing of this server a re-run belongs to: the one with this name, else the only one for this server. */
export function previousPairing(root: string, server: string, name: string): PairingEntry | undefined {
  const url = normalizeServerUrl(server);
  const mine = loadIndex(root).pairings.filter((p) => p.serverUrl === url);
  return mine.find((p) => p.label === name) ?? (mine.length === 1 ? mine[0] : undefined);
}

/** A pairing proof file: the server it belongs to and the workstation the token proves (never logged, never printed). */
export const PairingProofSchema = z.object({
  serverUrl: z.string().min(1),
  workstationId: z.string().min(1),
  runnerToken: z.string().min(1),
});
export type PairingProof = z.infer<typeof PairingProofSchema>;

/**
 * Writes the proof of this data directory's pairing with `server` (the one `previousPairing` picks) to `out`, readable by
 * this user only, for another runner on the same computer to re-link that workstation (`pair --previous-file`). Returns
 * false, writing nothing, when there is no usable pairing with that server.
 */
export function exportPairingProof(root: string, server: string, name: string, out: string): boolean {
  const prev = previousPairing(root, server, name);
  if (!prev || prev.disabled) return false;
  let c: ReturnType<typeof loadConfig>;
  try {
    c = loadConfig(entryConfigPath(root, prev));
  } catch {
    return false;
  }
  if (!c.runnerToken) return false;
  const proof: PairingProof = {
    serverUrl: normalizeServerUrl(server),
    workstationId: c.workstationId,
    runnerToken: c.runnerToken,
  };
  writeFileSync(out, JSON.stringify(proof), { mode: 0o600 });
  chmodSync(out, 0o600);
  return true;
}

/**
 * Reads and deletes a pairing proof file. A proof for another server, or one that does not parse, proves nothing (this
 * pairs as new, as without one); the file is removed in every case, so the token does not stay on disk.
 */
export function readPairingProof(
  file: string,
  server: string,
): { workstationId: string; runnerToken: string } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const p = PairingProofSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (!p.success || normalizeServerUrl(p.data.serverUrl) !== normalizeServerUrl(server)) return undefined;
    return { workstationId: p.data.workstationId, runnerToken: p.data.runnerToken };
  } catch {
    return undefined;
  } finally {
    try {
      rmSync(file, { force: true });
    } catch {
      // the installer deletes it too
    }
  }
}

export async function pairWithServer(input: PairInput): Promise<PairOutput> {
  const prev = previousPairing(input.root, input.server, input.name);
  let previous: { workstationId: string; runnerToken: string } | undefined;
  if (prev && !prev.disabled) {
    try {
      const c = loadConfig(entryConfigPath(input.root, prev));
      if (c.runnerToken) previous = { workstationId: c.workstationId, runnerToken: c.runnerToken };
    } catch {
      // an unreadable config proves nothing: this pairs as new (the server asks nothing then)
    }
  }
  // the proof handed over is read (and deleted) in every case; this data directory's own pairing wins over it
  const handed = input.previousFile ? readPairingProof(input.previousFile, input.server) : undefined;
  if (!previous && handed) previous = handed;
  const res = await postToServer({
    server: input.server,
    url: new URL('/api/runner/pair', input.server).toString(),
    body: {
      ...input.body,
      ...officePairFields(input.office),
      ...(previous ? { previous } : {}),
      ...(input.newWorkstation ? { newWorkstation: true } : {}),
    },
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.instanceCa ? { instanceCa: input.instanceCa } : {}),
    stillUsable: 'linkToken' in input.body ? 'the download link' : 'the pairing code',
  });
  const text = res.text;
  if (res.status === 409) {
    let err: { code?: string; message?: string; details?: { reason?: string; workstationName?: string } } =
      {};
    try {
      err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
    } catch {
      // not JSON: reported below as a plain failure
    }
    if (err.code === 'relink_refused')
      throw new RelinkRefusedError(
        err.message ?? 'the server did not re-link this computer',
        err.details?.reason ?? 'unknown',
        err.details?.workstationName,
      );
  }
  if (res.status === 401 || res.status === 403) {
    let err: { code?: string; message?: string; details?: { reason?: string } } = {};
    try {
      err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
    } catch {
      // not JSON: reported below as a plain failure
    }
    if (err.code === 'pairing_link_refused') {
      const r = PairingLinkRefusalSchema.safeParse(err.details?.reason);
      throw new PairingLinkRefusedError(r.success ? r.data : 'unknown');
    }
    if (err.code === 'signed_runner_required')
      throw new SignedRunnerRequiredError(err.message ?? 'this server accepts only a signed Guildwise app');
  }
  if (!res.ok) throw new Error(`pairing failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const paired = RunnerPairResponseSchema.parse(JSON.parse(text));
  // a re-link keeps the existing pairing entry (and with it every bit of local state); anything else is a new one
  const label = paired.relinked && prev ? prev.label : input.name;
  const added = addPairing(input.root, {
    serverUrl: input.server,
    label,
    workstationId: paired.workstationId,
    runnerToken: paired.runnerToken,
    mock: !!input.mock,
    ...(input.office
      ? { mode: 'office' as const, ...(input.office.reason ? { officeReason: input.office.reason } : {}) }
      : {}),
  });
  return { paired, added, ...(prev ? { previous: prev } : {}) };
}
