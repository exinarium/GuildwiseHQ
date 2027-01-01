/**
 * APP-21: the six Apple build commands (design sections 1, 5 and 7). macOS only; on any other system nothing is called.
 * The Guildwise app reaches the build user only through `sudo -n -u <build user> -- <broker> <verb>`; it never reads the
 * build user's files and trusts nothing the broker writes.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { macAppleBuildProfile } from '../box/macos-apple-profile.ts';
import { shellQuote } from '../setup/admin-command.ts';
import {
  BACKSTOP_EXTRA_MS,
  checkDaily,
  joinQueue,
  LimitError,
  type Limits,
  parseLimits,
  recordStart,
  releaseLock,
  takeLock,
} from './limits.ts';
import { type Mark, markCheck } from './mark.ts';
import {
  APPLE_ROOT,
  BROKER_PATH,
  dataPaths,
  KINDS,
  type Kind,
  MACHINE_STOPPED,
  newRunId,
  slotPaths,
} from './names.ts';
import { checkRecipe } from './recipe.ts';
import { type Parsed, parseResultStream, writeResultFolder } from './results.ts';
import { makeSource, RECIPE_PATH, readRecipeText, resolveCommit, SourceError } from './source.ts';
import type { AppleSystem } from './system.ts';

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from what the build prints
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

const BROKER_LOCK_POLL_MS = 100;
const BROKER_LOCK_WAIT_TRIES = 6000;

export const SLOT = 1;
export const EXIT = { ok: 0, failed: 1, refused: 2, admin: 3, timeout: 4, error: 5, resetFailed: 6 } as const;

export interface AppleCtx {
  sys: AppleSystem;
  dataDir: string;
  out(line: string): void;
  err(line: string): void;
  /** the argv of `guildwise-admin <args>` after sudo (the instance's own copy, with its --instance) */
  adminArgv(args: string[]): string[];
  /** a system path as this process sees it (the identity on a Mac; a temp root in tests) */
  sysPath(abs: string): string;
  alive(pid: number): boolean;
  pid: number;
  rand(): string;
}

export function notMac(ctx: Pick<AppleCtx, 'sys' | 'err'>): number | null {
  if (ctx.sys.platform === 'darwin') return null;
  ctx.err(`Apple builds run only on a Mac (this computer runs ${ctx.sys.platform}). Nothing was changed.`);
  return EXIT.refused;
}

/** The exact sudo argv for a broker verb: this user may start exactly that broker as exactly that build user. */
export function brokerArgv(
  verb: 'hello' | 'reset' | 'stop' | 'run',
  run?: { id: string; kind: Kind },
): string[] {
  const p = slotPaths(SLOT);
  const base = ['/usr/bin/sudo', '-n', '-u', p.buildUser, '--', BROKER_PATH, verb];
  return verb === 'run' && run ? [...base, '--run', run.id, '--kind', run.kind] : base;
}

function readSys(ctx: AppleCtx, abs: string): string {
  return readFileSync(ctx.sysPath(abs), 'utf8');
}

/** The mark, and the current user is the one it names; or a plain reason. */
function ownMark(ctx: AppleCtx): { ok: true; mark: Mark } | { ok: false; reason: string } {
  const c = markCheck(ctx.sys, SLOT, (abs) => readSys(ctx, abs));
  if (!c.ok)
    return {
      ok: false,
      reason: `Apple builds are not set up on this Mac: ${c.reason}. Run guildwise-runner apple setup.`,
    };
  const me = ctx.sys.me();
  if (me.name !== c.mark.runnerUser || me.uid !== c.mark.runnerUid)
    return {
      ok: false,
      reason: `Apple builds on this Mac belong to ${c.mark.runnerUser}; run this as that user.`,
    };
  return c;
}

function stoppedFlag(ctx: AppleCtx): boolean {
  return existsSync(ctx.sysPath(slotPaths(SLOT).stopped)) || existsSync(ctx.sysPath(MACHINE_STOPPED));
}

/** The reset verb, always after a fresh mark check; true only when the broker says every step passed. */
export async function resetBuildUser(ctx: AppleCtx): Promise<boolean> {
  return withBrokerLock(ctx, () => resetRaw(ctx));
}

/**
 * Only one stop or reset verb runs at a time, in this process and across processes: a stop ends every process of the
 * build user, so a second verb running beside it would be ended halfway.
 */
async function withBrokerLock<T>(ctx: AppleCtx, fn: () => Promise<T>): Promise<T> {
  const file = dataPaths(ctx.dataDir).brokerLock;
  mkdirSync(dataPaths(ctx.dataDir).root, { recursive: true, mode: 0o700 });
  for (let i = 0; !takeLock(file, ctx.pid, ctx.alive); i++) {
    if (i > BROKER_LOCK_WAIT_TRIES) throw new Error('another stop or reset did not finish in time');
    await new Promise((r) => setTimeout(r, BROKER_LOCK_POLL_MS));
  }
  try {
    return await fn();
  } finally {
    releaseLock(file, ctx.pid);
  }
}

async function resetRaw(ctx: AppleCtx): Promise<boolean> {
  const c = markCheck(ctx.sys, SLOT, (abs) => readSys(ctx, abs));
  if (!c.ok) {
    ctx.err(`The build user was not reset: ${c.reason}.`);
    return false;
  }
  const argv = brokerArgv('reset');
  const r = await ctx.sys.run(argv[0] as string, argv.slice(1), { timeoutMs: 600_000, maxBytes: 64 * 1024 });
  try {
    const j = JSON.parse(r.stdout.toString('utf8').trim().split('\n')[0] ?? '');
    return r.code === 0 && j?.ok === true;
  } catch {
    return false;
  }
}

/** Ends every process of the build user, after a fresh mark check. */
async function stopVerb(ctx: AppleCtx): Promise<boolean> {
  return withBrokerLock(ctx, () => stopRaw(ctx));
}

async function stopRaw(ctx: AppleCtx): Promise<boolean> {
  const c = markCheck(ctx.sys, SLOT, (abs) => readSys(ctx, abs));
  if (!c.ok) {
    ctx.err(`No process was ended: ${c.reason}.`);
    return false;
  }
  const argv = brokerArgv('stop');
  const r = await ctx.sys.run(argv[0] as string, argv.slice(1), { timeoutMs: 60_000, maxBytes: 64 * 1024 });
  return r.code === 0;
}

// ------------------------------------------------------------------------------------------------------- setup

export interface SetupOpts {
  wallMinutes?: string;
  runsPerDay?: string;
  waiting?: string;
  diskFloorGb?: string;
  runWriteGb?: string;
  runnerHomes?: string[];
}

export async function appleSetup(ctx: AppleCtx, o: SetupOpts = {}): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const d = dataPaths(ctx.dataDir);
  mkdirSync(d.root, { recursive: true, mode: 0o700 });
  const me = ctx.sys.me();
  const profile = macAppleBuildProfile({
    home: slotPaths(SLOT).home,
    appleRoot: APPLE_ROOT,
    runnerHomes: o.runnerHomes ?? [`/private/var/${me.name}`],
  });
  writeFileSync(d.profile, profile, { mode: 0o600 });
  const limits: string[] = [];
  const add = (flag: string, v?: string) => {
    if (v !== undefined) limits.push(flag, v);
  };
  add('--wall-minutes', o.wallMinutes);
  add('--runs-per-day', o.runsPerDay);
  add('--waiting', o.waiting);
  add('--disk-floor-gb', o.diskFloorGb);
  add('--run-write-gb', o.runWriteGb);
  const args = ['apple', 'setup', '--for', me.name, '--profile', d.profile, ...limits];
  const argv = ctx.adminArgv(args);
  const cmd = ['sudo', ...argv.map(shellQuote)].join(' ');
  if (!ctx.sys.isTTY() || !(await canSudo(ctx))) {
    ctx.out('An administrator of this Mac runs this once (it asks for the password one time):');
    ctx.out(`  ${cmd}`);
    ctx.out('Nothing was changed.');
    return EXIT.admin;
  }
  // sudo asks for the password itself, with the terminal attached; the Guildwise app never reads or keeps it
  const r = await ctx.sys.run('/usr/bin/sudo', argv, { tty: true, timeoutMs: 3_600_000 });
  return r.code === 0 ? EXIT.ok : (r.code ?? EXIT.error);
}

async function canSudo(ctx: AppleCtx): Promise<boolean> {
  const me = ctx.sys.me();
  return ctx.sys.isMember(me.name, 'admin');
}

// ------------------------------------------------------------------------------------------------------- check

export async function appleCheck(ctx: AppleCtx, json = false): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const lines: { item: string; ok: boolean; detail: string }[] = [];
  const add = (item: string, ok: boolean, detail: string) => lines.push({ item, ok, detail });
  const p = slotPaths(SLOT);
  const c = ownMark(ctx);
  add('build user and mark', c.ok, c.ok ? `${p.buildUser}, user id ${c.mark.uid}` : c.reason);
  const b = ctx.sys.lstat(BROKER_PATH);
  add(
    'broker',
    Boolean(b?.isFile && !b.isLink && b.uid === 0 && !(b.mode & 0o022)),
    b ? 'only an administrator can change it' : 'missing: run guildwise-runner apple setup',
  );
  const s = ctx.sys.lstat(p.sudoers);
  let sudoOk = Boolean(s?.isFile && !s.isLink && s.uid === 0 && (s.mode & 0o777) === 0o440);
  if (sudoOk && c.ok) {
    try {
      sudoOk =
        readSys(ctx, p.sudoers) === `${c.mark.runnerUser} ALL=(${p.buildUser}) NOPASSWD: ${BROKER_PATH}\n`;
    } catch {
      sudoOk = false;
    }
  }
  add(
    'sudo line',
    sudoOk,
    sudoOk ? p.sudoers : `${p.sudoers} is missing or changed: run guildwise-runner apple setup`,
  );
  let profileOk = false;
  try {
    profileOk = readSys(ctx, p.profile) === readFileSync(dataPaths(ctx.dataDir).profile, 'utf8');
  } catch {}
  add('profile', profileOk, profileOk ? 'up to date' : 'out of date: run guildwise-runner apple setup again');
  add(
    'stopped',
    !stoppedFlag(ctx),
    stoppedFlag(ctx) ? 'Apple builds are stopped: guildwise-runner apple start' : 'runs allowed',
  );
  if (c.ok) {
    const argv = brokerArgv('hello');
    const r = await ctx.sys.run(argv[0] as string, argv.slice(1), {
      timeoutMs: 120_000,
      maxBytes: 256 * 1024,
    });
    let h: Record<string, unknown> | null = null;
    try {
      h = JSON.parse(r.stdout.toString('utf8').trim().split('\n')[0] ?? '');
    } catch {}
    if (r.code !== 0 || !h)
      add('broker answer', false, 'the broker did not answer: run guildwise-runner apple setup again');
    else {
      add(
        'broker answer',
        h.markOk === true,
        h.markOk === true ? 'the build user answers' : 'the broker does not see the mark',
      );
      const xcode = (h.xcode as { version?: string } | undefined)?.version;
      add(
        'Xcode',
        Boolean(xcode),
        xcode ? String(xcode).slice(0, 80) : 'not found: install Xcode and open it once',
      );
      const runtimes = Array.isArray(h.runtimes) ? h.runtimes.length : 0;
      add('simulator runtimes', runtimes > 0, `${runtimes} found`);
      const ids = Number(h.identities) || 0;
      add(
        'signing identities',
        ids === 0,
        ids === 0 ? 'none (builds never sign)' : `${ids}: remove them from the build user`,
      );
      add(
        'simulator service',
        h.simulatorService === 'own',
        String(h.simulatorService ?? 'none').slice(0, 10),
      );
    }
  }
  if (json) ctx.out(JSON.stringify({ ok: lines.every((l) => l.ok), lines }));
  else for (const l of lines) ctx.out(`${l.ok ? 'ok     ' : 'problem'} ${l.item}: ${l.detail}`);
  return lines.every((l) => l.ok) ? EXIT.ok : EXIT.failed;
}

// ------------------------------------------------------------------------------------------------------- run

export interface RunOpts {
  commit: string;
  kind: string;
  recipe?: string;
  out?: string;
  json?: boolean;
  /** tests: an abort signal standing for Ctrl-C */
  signal?: AbortSignal;
}

function stateOf(
  code: number | null,
  signal: string | null,
  parsed: Parsed,
  stopped: boolean,
  backstop: boolean,
  refusal: string | null,
): string {
  if (stopped) return 'stopped';
  if (backstop || code === 124) return 'timeout';
  if (code === 125) return 'limit';
  if (code === 75) return refusal === 'disk' ? 'limit' : 'refused';
  if (code !== 0 || signal) return 'error';
  const buildFailed = parsed.steps.some((s) => !s.ok);
  if (buildFailed) return 'build_failed';
  if (!parsed.counts && parsed.steps.some((s) => s.name === 'test-without-building')) return 'error';
  if (parsed.counts && parsed.counts.failed > 0) return 'failed';
  if (!parsed.steps.some((s) => s.name === 'results' && s.ok)) return 'error';
  return 'passed';
}

const STATE_EXIT: Record<string, number> = {
  passed: EXIT.ok,
  failed: EXIT.failed,
  build_failed: EXIT.failed,
  refused: EXIT.refused,
  stopped: EXIT.refused,
  timeout: EXIT.timeout,
  limit: EXIT.timeout,
  error: EXIT.error,
};

async function collect(stream: NodeJS.ReadableStream, max: number, onOver: () => void): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let over = false;
  for await (const c of stream as AsyncIterable<Buffer>) {
    if (over) continue;
    total += c.length;
    if (total > max) {
      over = true;
      onOver();
      continue;
    }
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

export async function appleRun(ctx: AppleCtx, folder: string, o: RunOpts): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const refuse = (msg: string, code: number = EXIT.refused) => {
    ctx.err(msg);
    return code;
  };
  if (!(KINDS as readonly string[]).includes(o.kind)) {
    const c = checkRecipe('{}', o.kind);
    return refuse(c.ok ? 'not a kind' : (c.problems[0] as string));
  }
  const kind = o.kind as Kind;
  const m = ownMark(ctx);
  if (!m.ok) return refuse(m.reason);
  if (stoppedFlag(ctx))
    return refuse('Apple builds are stopped on this Mac. Start them with guildwise-runner apple start.');
  if (kind !== 'build') {
    // phone and watch runs need the build user's own simulator service; started through sudo it may be another user's or none
    const hello = brokerArgv('hello');
    const h = await ctx.sys.run(hello[0] as string, hello.slice(1), {
      timeoutMs: 120_000,
      maxBytes: 256 * 1024,
    });
    let service = 'none';
    try {
      service = String(JSON.parse(h.stdout.toString('utf8').trim().split('\n')[0] ?? '').simulatorService);
    } catch {}
    if (h.code !== 0 || service !== 'own')
      return refuse(
        `The simulators do not start for the build user on this Mac (simulator service: ${service.slice(0, 10)}). Nothing was run. Run guildwise-runner apple check.`,
      );
  }
  const d = dataPaths(ctx.dataDir);
  mkdirSync(d.runs, { recursive: true, mode: 0o700 });
  if (existsSync(d.active)) {
    if (!(await resetBuildUser(ctx)))
      return refuse(
        'The build user is not clean after an earlier run and could not be reset. Run guildwise-runner apple stop, then try again.',
        EXIT.resetFailed,
      );
    rmSync(d.active, { force: true });
  }
  const limits: Limits = parseLimits(
    existsSync(ctx.sysPath(slotPaths(SLOT).limits)) ? readSys(ctx, slotPaths(SLOT).limits) : null,
  );
  const now = ctx.sys.now();
  const id = newRunId(now, ctx.rand());
  // the recipe and the source, from the commit only
  let sha: string;
  let recipe: ReturnType<typeof checkRecipe>;
  let source: Awaited<ReturnType<typeof makeSource>>;
  try {
    checkDaily(d.history, now, limits);
    sha = await resolveCommit(ctx.sys, folder, o.commit);
    const recipePath = o.recipe ?? RECIPE_PATH;
    recipe = checkRecipe(await readRecipeText(ctx.sys, folder, sha, recipePath), kind);
    if (!recipe.ok) return refuse(`The recipe was refused:\n  ${recipe.problems.join('\n  ')}`);
    const container =
      'project' in recipe.recipe.container
        ? recipe.recipe.container.project
        : recipe.recipe.container.workspace;
    source = await makeSource(
      ctx.sys,
      folder,
      sha,
      recipe.recipe.projectPath,
      container,
      limits.sourceMaxBytes,
    );
  } catch (e) {
    if (e instanceof SourceError || e instanceof LimitError) return refuse(e.message);
    throw e;
  }
  // one run at a time, at most `waiting` in line
  let ticket: string;
  try {
    ticket = joinQueue(d.queue, id, ctx.pid, limits, ctx.alive);
  } catch (e) {
    if (e instanceof LimitError) return refuse(e.message);
    throw e;
  }
  try {
    while (!takeLock(d.lock, ctx.pid, ctx.alive)) {
      if (o.signal?.aborted) return refuse('The run was stopped before it started.');
      await new Promise((r) => setTimeout(r, 2000));
    }
  } finally {
    rmSync(ticket, { force: true });
  }
  const startedAt = ctx.sys.now();
  recordStart(d.history, { id, at: startedAt.toISOString(), kind, commit: sha });
  writeFileSync(d.active, JSON.stringify({ id, at: startedAt.toISOString() }), { mode: 0o600 });
  let code: number | null = null;
  let signal: string | null = null;
  let backstop = false;
  let resetOk = false;
  let stream: Buffer = Buffer.alloc(0);
  let refusal: string | null = null;
  let errorText: string | null = null;
  let stopping: Promise<boolean> | null = null;
  try {
    const header = JSON.stringify({
      v: 1,
      run: id,
      kind,
      commit: sha,
      recipe: recipe.recipe,
      sourceBytes: source.tar.length,
      sourceSha256: createHash('sha256').update(source.tar).digest('hex'),
    });
    const argv = brokerArgv('run', { id, kind });
    const child = ctx.sys.start(argv[0] as string, argv.slice(1));
    const stopNow = () => {
      stopping ??= stopVerb(ctx).catch(() => false);
    };
    const timer = setTimeout(
      () => {
        backstop = true;
        stopNow();
      },
      limits.wallMinutes * 60_000 + BACKSTOP_EXTRA_MS,
    );
    o.signal?.addEventListener('abort', stopNow, { once: true });
    child.stdin.on('error', () => {});
    child.stdin.write(`${header}\n`);
    child.stdin.end(source.tar);
    const errLines: string[] = [];
    const errDone = (async () => {
      let buf = '';
      for await (const c of child.stderr as AsyncIterable<Buffer>) {
        buf += c.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).replace(CONTROL_CHARS, '').slice(0, 500);
          buf = buf.slice(nl + 1);
          if (errLines.length < 2000) {
            errLines.push(line);
            ctx.out(line);
          }
          nl = buf.indexOf('\n');
        }
      }
    })();
    try {
      stream = await collect(child.stdout, 150 * 1024 * 1024, stopNow);
      const end = await child.exited;
      await errDone;
      code = end.code;
      signal = end.signal;
      for (const l of errLines) {
        try {
          const j = JSON.parse(l);
          if (j && typeof j.refused === 'string') refusal = j.refused.slice(0, 20);
        } catch {}
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    errorText = String((e as Error)?.message ?? e).slice(0, 300);
  } finally {
    // whatever the end: a killed broker runs no finally of its own, so the reset verb always runs from here
    try {
      await stopping;
      resetOk = await resetBuildUser(ctx);
    } catch {
      resetOk = false;
    }
    if (resetOk) rmSync(d.active, { force: true });
    releaseLock(d.lock, ctx.pid);
  }
  const parsed = parseResultStream(stream);
  const stopped = stoppedFlag(ctx) || Boolean(o.signal?.aborted);
  const state = errorText ? 'error' : stateOf(code, signal, parsed, stopped, backstop, refusal);
  const endedAt = ctx.sys.now();
  const dir = o.out ?? join(d.runs, id, 'result');
  mkdirSync(join(d.runs, id), { recursive: true, mode: 0o700 });
  const result = writeResultFolder(dir, parsed, {
    run: id,
    kind,
    commit: sha,
    state,
    reason:
      errorText ??
      (state === 'refused' ? `The build user refused the run (${refusal ?? 'no reason'}).` : null) ??
      (signal ? `The build ended unexpectedly (signal ${signal}).` : null),
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    seconds: Math.round((endedAt.getTime() - startedAt.getTime()) / 1000),
    sourceBytes: source.tar.length,
    leftOut: source.leftOut,
    reset: resetOk ? 'done' : 'failed',
  });
  if (o.json) ctx.out(JSON.stringify(result));
  else {
    ctx.out(
      `Apple ${kind} run ${id}: ${state}${result.counts ? ` (passed ${result.counts.passed}, failed ${result.counts.failed}, skipped ${result.counts.skipped})` : ''}`,
    );
    ctx.out(`Result folder: ${dir}`);
    if (!resetOk)
      ctx.err(
        'The build user could not be reset after the run. Run guildwise-runner apple stop before the next run.',
      );
  }
  return resetOk ? (STATE_EXIT[state] ?? EXIT.error) : EXIT.resetFailed;
}

// ------------------------------------------------------------------------------------------------------- stop, start

export async function appleStop(ctx: AppleCtx): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const m = ownMark(ctx);
  if (!m.ok) {
    ctx.err(m.reason);
    return EXIT.refused;
  }
  // a local file and a local sudo: no network and no server
  writeFileSync(
    ctx.sysPath(slotPaths(SLOT).stopped),
    JSON.stringify({ at: ctx.sys.now().toISOString(), by: 'apple stop' }),
    { mode: 0o644 },
  );
  const { killed, reset } = await withBrokerLock(ctx, async () => ({
    killed: await stopRaw(ctx),
    reset: await resetRaw(ctx),
  }));
  if (reset) rmSync(dataPaths(ctx.dataDir).active, { force: true });
  if (killed && reset) {
    ctx.out(
      'Apple builds are stopped. The build user was reset. guildwise-runner apple start allows runs again.',
    );
    return EXIT.ok;
  }
  ctx.err(
    'Apple builds are stopped, but the build user could not be fully reset. Run guildwise-runner apple stop again.',
  );
  return EXIT.resetFailed;
}

export async function appleStart(ctx: AppleCtx): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const m = ownMark(ctx);
  if (!m.ok) {
    ctx.err(m.reason);
    return EXIT.refused;
  }
  if (existsSync(ctx.sysPath(MACHINE_STOPPED))) {
    ctx.err('An administrator of this Mac stopped Apple builds for everyone.');
    return EXIT.refused;
  }
  const d = dataPaths(ctx.dataDir);
  if (existsSync(d.active)) {
    if (!(await resetBuildUser(ctx))) {
      ctx.err('The build user could not be reset, so runs stay stopped.');
      return EXIT.resetFailed;
    }
    rmSync(d.active, { force: true });
  }
  rmSync(ctx.sysPath(slotPaths(SLOT).stopped), { force: true });
  ctx.out('Apple builds can run again.');
  return EXIT.ok;
}

// ------------------------------------------------------------------------------------------------------- remove

export async function appleRemove(ctx: AppleCtx): Promise<number> {
  const gate = notMac(ctx);
  if (gate !== null) return gate;
  const d = dataPaths(ctx.dataDir);
  const args = ['apple', 'remove', '--slot', String(SLOT)];
  if (existsSync(ctx.sysPath(slotPaths(SLOT).mark))) {
    const argv = ctx.adminArgv(args);
    const cmd = ['sudo', ...argv.map(shellQuote)].join(' ');
    if (!ctx.sys.isTTY() || !(await canSudo(ctx))) {
      ctx.out('An administrator of this Mac runs this once (it asks for the password one time):');
      ctx.out(`  ${cmd}`);
      ctx.out(`Then run guildwise-runner apple remove again to remove this user's own Apple build data.`);
      return EXIT.admin;
    }
    const r = await ctx.sys.run('/usr/bin/sudo', argv, { tty: true, timeoutMs: 600_000 });
    if (r.code !== 0) return r.code ?? EXIT.error;
  }
  // the Guildwise app's own data goes only once the mark is gone (checked, not assumed)
  if (existsSync(ctx.sysPath(slotPaths(SLOT).mark))) {
    ctx.err('The mark is still there, so the Guildwise app kept its Apple build data.');
    return EXIT.failed;
  }
  rmSync(d.root, { recursive: true, force: true });
  ctx.out('Apple builds were removed from this Mac for this user.');
  return EXIT.ok;
}

export function defaultRand(): string {
  return randomBytes(2).toString('hex');
}
