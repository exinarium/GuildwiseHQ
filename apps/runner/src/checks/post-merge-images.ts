import { spawn as nodeSpawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import {
  ImageSourceSchema,
  POST_MERGE_MESSAGE_MAX,
  POST_MERGE_OUTPUT_TAIL,
  type PostMergeImageJob,
  type PostMergeImageResult,
  type RunDockerOff,
  runDockerAccess,
  runDockerOffText,
} from '@aom/shared';
import picomatch from 'picomatch';
import { cliHint } from '../policy/local-command.ts';
import { redactSecrets } from '../secrets/redact.ts';
import { stripAnsi } from './attribute.ts';
import { dockerfileInputs, pathMatches } from './dockerfile-inputs.ts';
import type { Captured } from './run.ts';

/**
 * The image phase of a post-merge run: build each image the merge touched on the runner's own Docker daemon (no push,
 * no tag, never in the check sandbox), check it, and remove it. Argv only, never a shell.
 */

export const POST_MERGE_IMAGE_LABEL = 'guildwise.post-merge';

export interface DockerRunOpts {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  cwd?: string | undefined;
}

/** The docker CLI of the runner. Tests inject a fake. */
export interface DockerCli {
  run(argv: string[], o: DockerRunOpts): Promise<Captured>;
}

const CAP = 400_000;

export function defaultDockerCli(env: NodeJS.ProcessEnv = process.env): DockerCli {
  return {
    run: (argv, o) =>
      new Promise((res) => {
        let out = '';
        let capped = false;
        let timedOut = false;
        let aborted = false;
        let done = false;
        const child = nodeSpawn('docker', argv, {
          cwd: o.cwd,
          env: {
            PATH: env.PATH ?? '',
            HOME: env.HOME ?? '',
            ...(env.DOCKER_HOST ? { DOCKER_HOST: env.DOCKER_HOST } : {}),
            DOCKER_BUILDKIT: '1',
            BUILDX_NO_DEFAULT_ATTESTATIONS: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const fin = (c: Partial<Captured>) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          o.signal?.removeEventListener('abort', onAbort);
          res({ output: out, capped, exitCode: null, timedOut, aborted, ...c });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, o.timeoutMs);
        timer.unref?.();
        const onAbort = () => {
          aborted = true;
          child.kill('SIGKILL');
        };
        o.signal?.addEventListener('abort', onAbort, { once: true });
        const take = (b: Buffer) => {
          if (out.length < CAP) out += b.toString('utf8');
          else capped = true;
        };
        child.stdout?.on('data', take);
        child.stderr?.on('data', take);
        child.on('error', (e) => fin({ spawnError: e.message }));
        child.on('close', (code) => fin({ exitCode: code }));
      }),
  };
}

// ---------------------------------------------------------------------------------------------- detection

export interface ImageFiles {
  /** Reads a repository file at the merged head; null when it does not exist. */
  read(path: string): string | null;
}

/** Which of the images does the changed list touch? A missing range counts as touched (conservative). */
export function touchedImages(
  images: readonly PostMergeImageJob[],
  changed: (since: string | null) => string[] | null,
  files: ImageFiles,
): PostMergeImageJob[] {
  return images.filter((im) => {
    const list = changed(im.sinceSha);
    if (list === null) return true;
    if (list.length === 0) return false;
    if (im.paths && im.paths.length > 0) {
      const m = picomatch(im.paths, { dot: true });
      return list.some((p) => m(p));
    }
    if (im.source.from === 'compose') {
      // the compose file itself; the build section's inputs are checked once it is resolved to a Dockerfile source
      const file = im.source.file;
      return list.some((p) => p === file);
    }
    const src = im.source;
    const text = files.read(src.dockerfile);
    if (text === null) return true;
    const inputs = dockerfileInputs({
      dockerfileText: text,
      dockerfile: src.dockerfile,
      context: src.context,
      target: src.target,
      buildContexts: src.buildContexts,
    });
    const ignore = {
      text:
        files.read(`${src.dockerfile}.dockerignore`) ?? files.read(posix.join(src.context, '.dockerignore')),
      context: src.context,
    };
    return list.some((p) => pathMatches(p, inputs, ignore));
  });
}

// -------------------------------------------------------------------------------------- classification

const COULD_NOT = [
  { re: /no space left on device/i, env: 'disk' },
  {
    re: /cannot connect to the docker daemon|error during connect|is the docker daemon running/i,
    env: 'docker',
  },
  {
    re: /failed to resolve source metadata|dial tcp|i\/o timeout|tls handshake timeout|temporary failure in name resolution|toomanyrequests|connection refused/i,
    env: 'network',
  },
  {
    re: /unknown flag|unknown shorthand flag|buildx.*not.*(found|installed)|--build-context/i,
    env: 'buildx',
  },
] as const;

export function classifyDockerFailure(output: string): { environment: string } | null {
  for (const c of COULD_NOT) if (c.re.test(output)) return { environment: c.env };
  return null;
}

/** The failing step and the last error lines of a `--progress plain` build output. */
export function buildFailureSummary(output: string): string {
  const lines = stripAnsi(output).split(/\r?\n/);
  const errIx = lines.findIndex((l) => /^ERROR:|^#\d+ ERROR:|process ".*" did not complete/.test(l));
  const step = [...lines.slice(0, errIx < 0 ? lines.length : errIx)]
    .reverse()
    .find((l) => /^#\d+ \[.*\] RUN /.test(l));
  const errs = lines.filter((l) => /ERROR|error:|Error:/.test(l)).slice(-6);
  const tail = errs.length ? errs : lines.filter((l) => l.trim()).slice(-8);
  return redactSecrets([...(step ? [step] : []), ...tail].join('\n')).slice(0, POST_MERGE_MESSAGE_MAX);
}

// ------------------------------------------------------------------------------------------------ run

export interface ImageRunInput {
  images: readonly PostMergeImageJob[];
  /** The checkout of the merged head. */
  checkout: string;
  head: string;
  runId: string;
  allowDocker: boolean;
  localDockerOff: () => RunDockerOff[];
  docker: DockerCli;
  signal?: AbortSignal | undefined;
  waitIdle: () => Promise<void>;
  /** Changed paths between `since` and the head; null: the range is unknown. */
  changed: (since: string | null) => string[] | null;
  logDir: string;
  tmpRoot: string;
  /** Cap for the build cache after the run (GB). */
  cacheGb?: number;
  now?: () => number;
}

const safeName = (n: string) => n.replace(/[^A-Za-z0-9._-]+/g, '-');
const isInside = (root: string, p: string): boolean => {
  const r = resolve(root);
  const x = resolve(p);
  return x === r || x.startsWith(`${r}/`);
};

export function buildArgv(
  im: PostMergeImageJob,
  o: { checkout: string; iidfile: string; runId: string },
): string[] | { error: string } {
  const src = im.source;
  if (src.from !== 'dockerfile') return { error: 'not a Dockerfile source' };
  const abs = (p: string) => resolve(o.checkout, p);
  const paths = [src.dockerfile, src.context, ...Object.values(src.buildContexts)];
  if (paths.some((p) => !isInside(o.checkout, abs(p)))) return { error: 'a path leaves the repository' };
  return [
    'build',
    '--progress',
    'plain',
    '--load',
    '--iidfile',
    o.iidfile,
    '--label',
    `${POST_MERGE_IMAGE_LABEL}=${o.runId}`,
    '--file',
    abs(src.dockerfile),
    ...(src.target ? ['--target', src.target] : []),
    ...Object.entries(src.buildArgs).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]),
    ...Object.entries(src.buildContexts).flatMap(([k, v]) => ['--build-context', `${k}=${abs(v)}`]),
    abs(src.context),
  ];
}

/** The command line for a bug card: no absolute paths, never a tag or push. */
const showCommand = (argv: string[], checkout: string): string =>
  `docker ${argv.map((a) => a.split(checkout).join('.').replace(/^\.\//, '')).join(' ')}`.slice(0, 2000);

/** What `docker compose config` says about a service's build section, as a Dockerfile source. */
export type ComposeResolution =
  | { ok: true; job: PostMergeImageJob }
  | { ok: false; kind: 'failed' | 'could_not_run'; message: string; environment: string | null };

export async function resolveCompose(
  cli: DockerCli,
  checkout: string,
  im: PostMergeImageJob,
  signal?: AbortSignal,
): Promise<ComposeResolution> {
  const src = im.source;
  if (src.from !== 'compose') return { ok: true, job: im };
  const bad = (message: string): ComposeResolution => ({
    ok: false,
    kind: 'failed',
    message,
    environment: null,
  });
  const file = resolve(checkout, src.file);
  if (!isInside(checkout, file) || !existsSync(file))
    return bad(`${src.file} does not exist in the repository`);
  const r = await cli.run(
    ['compose', '-f', file, '--project-directory', dirname(file), 'config', '--format', 'json'],
    { timeoutMs: 60_000, signal, cwd: checkout },
  );
  const text = stripAnsi(r.output);
  if (r.exitCode !== 0) {
    if (
      r.spawnError ||
      r.timedOut ||
      r.aborted ||
      /is not a docker command|unknown shorthand flag/i.test(text)
    )
      return {
        ok: false,
        kind: 'could_not_run',
        message: `docker compose is not available: ${(r.spawnError ?? text.trim()).slice(0, 200) || 'no answer'}`,
        environment: 'docker',
      };
    const env = classifyDockerFailure(text);
    if (env)
      return {
        ok: false,
        kind: 'could_not_run',
        message: text.trim().slice(-200),
        environment: env.environment,
      };
    return bad(`${src.file} is not a valid compose file: ${redactSecrets(text.trim()).slice(-300)}`);
  }
  let svc: { build?: unknown } | undefined;
  try {
    svc = (JSON.parse(text) as { services?: Record<string, { build?: unknown }> }).services?.[src.service];
  } catch {
    return bad(`${src.file}: docker compose printed no JSON`);
  }
  if (!svc) return bad(`${src.file} has no service ${src.service}`);
  const build = svc.build;
  if (build === undefined || build === null) return bad(`service ${src.service} has no build section`);
  const o: Record<string, unknown> =
    typeof build === 'string' ? { context: build } : (build as Record<string, unknown>);
  const rel = (p: unknown): string | null => {
    if (typeof p !== 'string' || !p || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('git@')) return null;
    const abs = resolve(checkout, p);
    if (!isInside(checkout, abs)) return null;
    return posix.normalize(abs.slice(resolve(checkout).length).replace(/^\/+/, '') || '.');
  };
  const context = rel(o.context ?? '.');
  if (context === null)
    return bad(`service ${src.service}: the build context is remote or outside the repository`);
  const df = typeof o.dockerfile === 'string' && o.dockerfile ? o.dockerfile : 'Dockerfile';
  const dockerfile = df.startsWith('/') ? rel(df) : posix.normalize(posix.join(context, df));
  if (dockerfile === null) return bad(`service ${src.service}: the Dockerfile is outside the repository`);
  const buildArgs: Record<string, string> = {};
  for (const [k, v] of Object.entries((o.args ?? {}) as Record<string, unknown>))
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') buildArgs[k] = String(v);
  const buildContexts: Record<string, string> = {};
  for (const [k, v] of Object.entries((o.additional_contexts ?? {}) as Record<string, unknown>)) {
    const p = rel(v);
    if (p === null)
      return bad(`service ${src.service}: additional context ${k} is remote or outside the repository`);
    buildContexts[k] = p;
  }
  const parsed = ImageSourceSchema.safeParse({
    from: 'dockerfile',
    dockerfile,
    context,
    ...(typeof o.target === 'string' && o.target ? { target: o.target } : {}),
    buildArgs,
    buildContexts,
  });
  if (!parsed.success)
    return bad(
      `service ${src.service}: the build section is not usable (${parsed.error.issues[0]?.message ?? ''})`,
    );
  return { ok: true, job: { ...im, source: parsed.data } };
}

export async function runImageBuilds(i: ImageRunInput): Promise<PostMergeImageResult[]> {
  const now = i.now ?? Date.now;
  const files: ImageFiles = {
    read: (p) => {
      try {
        const f = resolve(i.checkout, p);
        return isInside(i.checkout, f) && existsSync(f) ? readFileSync(f, 'utf8') : null;
      } catch {
        return null;
      }
    },
  };
  const direct = touchedImages(i.images, i.changed, files);
  const access = runDockerAccess(i.allowDocker, i.localDockerOff());
  const out: PostMergeImageResult[] = [];
  const base = { failing: [], outputTail: null, sizeBytes: null, command: null, environment: null };
  if (!access.allowed) {
    if (direct.length === 0) return [];
    const reason = `images are not built: ${runDockerOffText(access.off, cliHint)}`.slice(0, 500);
    return direct.map((im) => ({ ...base, name: im.name, outcome: 'skipped', reason, durationMs: 0 }));
  }
  // a compose image is resolved to its Dockerfile source; its build section's inputs decide whether it is touched
  const work: PostMergeImageJob[] = [];
  const done: PostMergeImageResult[] = [];
  for (const im of i.images) {
    const selected = direct.includes(im);
    if (im.source.from !== 'compose') {
      if (selected) work.push(im);
      continue;
    }
    const hasChanges = (i.changed(im.sinceSha)?.length ?? 1) > 0;
    if (!selected && !hasChanges) continue;
    await i.waitIdle();
    const res = await resolveCompose(i.docker, i.checkout, im, i.signal).catch(
      (err): ComposeResolution => ({
        ok: false,
        kind: 'could_not_run',
        message: err instanceof Error ? err.message : String(err),
        environment: 'docker',
      }),
    );
    if (!res.ok) {
      if (!selected) continue;
      const file = im.source.from === 'compose' ? im.source.file : '';
      done.push(
        res.kind === 'could_not_run'
          ? {
              ...base,
              name: im.name,
              outcome: 'could_not_run',
              reason: res.message.slice(0, 500),
              environment: res.environment,
              durationMs: 0,
            }
          : {
              ...base,
              name: im.name,
              outcome: 'failed',
              reason: res.message.slice(0, 500),
              durationMs: 0,
              failing: [{ file, name: 'build', message: res.message.slice(0, POST_MERGE_MESSAGE_MAX) }],
            },
      );
      continue;
    }
    if (selected || touchedImages([res.job], i.changed, files).length > 0) work.push(res.job);
  }
  out.push(...done);
  for (const im of work) {
    if (i.signal?.aborted) break;
    await i.waitIdle();
    const t0 = now();
    const r = await buildOne(i, im, base).catch(
      (err): PostMergeImageResult => ({
        ...base,
        name: im.name,
        outcome: 'could_not_run',
        reason: `the image build could not start: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          500,
        ),
        durationMs: 0,
      }),
    );
    out.push({ ...r, durationMs: Math.max(0, now() - t0) });
  }
  return out;
}

type Base = Pick<PostMergeImageResult, 'failing' | 'outputTail' | 'sizeBytes' | 'command' | 'environment'>;

async function buildOne(i: ImageRunInput, im: PostMergeImageJob, base: Base): Promise<PostMergeImageResult> {
  const name = im.name;
  const couldNot = (reason: string, environment: string | null, extra: Partial<PostMergeImageResult> = {}) =>
    ({
      ...base,
      name,
      outcome: 'could_not_run',
      reason: reason.slice(0, 500),
      environment,
      durationMs: 0,
      ...extra,
    }) as PostMergeImageResult;
  const tmp = join(i.tmpRoot, safeName(name));
  mkdirSync(tmp, { recursive: true });
  const iidfile = join(tmp, 'iid');
  const cli = i.docker;
  const label = `${POST_MERGE_IMAGE_LABEL}=${i.runId}`;
  let imageId: string | null = null;
  try {
    // preflight
    const info = await cli.run(['info', '--format', '{{.ServerVersion}} {{.DockerRootDir}}'], {
      timeoutMs: 60_000,
      signal: i.signal,
    });
    if (info.exitCode !== 0)
      return couldNot(
        `Docker did not answer: ${stripAnsi(info.output).trim().slice(0, 200) || info.spawnError || 'no answer'}`,
        'docker',
      );
    const bx = await cli.run(['buildx', 'version'], { timeoutMs: 60_000, signal: i.signal });
    if (bx.exitCode !== 0) return couldNot('docker buildx is not available on this computer', 'buildx');
    const rootDir = stripAnsi(info.output).trim().split(/\s+/)[1];
    if (rootDir) {
      try {
        const s = statfsSync(rootDir);
        const freeGb = (s.bavail * s.bsize) / 1024 ** 3;
        if (freeGb < im.minFreeGb)
          return couldNot(`only ${freeGb.toFixed(1)} GB free for Docker, ${im.minFreeGb} GB needed`, 'disk');
      } catch {
        // the root may not be readable by the runner: the daemon reports a full disk itself
      }
    }
    const argv = buildArgv(im, { checkout: i.checkout, iidfile, runId: i.runId });
    if (!Array.isArray(argv)) {
      return im.source.from === 'compose'
        ? ({
            ...base,
            name,
            outcome: 'skipped',
            reason:
              'compose services are not built by this Guildwise app yet: describe the image as a Dockerfile',
            durationMs: 0,
          } as PostMergeImageResult)
        : {
            ...base,
            name,
            outcome: 'failed',
            reason: argv.error,
            durationMs: 0,
            failing: [
              {
                file: im.source.from === 'dockerfile' ? im.source.dockerfile : '',
                name: 'build',
                message: argv.error,
              },
            ],
          };
    }
    const command = showCommand(argv, i.checkout);
    const dockerfile = im.source.from === 'dockerfile' ? im.source.dockerfile : '';
    const b = await cli.run(argv, { timeoutMs: im.timeoutMin * 60_000, signal: i.signal, cwd: i.checkout });
    const text = stripAnsi(b.output);
    try {
      mkdirSync(i.logDir, { recursive: true });
      const { writeFileSync } = await import('node:fs');
      writeFileSync(join(i.logDir, `image-${safeName(name)}.log`), redactSecrets(text));
    } catch {
      // the log is a convenience
    }
    const tail = redactSecrets(text).slice(-POST_MERGE_OUTPUT_TAIL) || null;
    if (b.aborted) return couldNot('the run was stopped', null, { command, outputTail: tail });
    if (b.timedOut)
      return couldNot(`the build ran past ${im.timeoutMin} minutes`, 'timeout', {
        command,
        outputTail: tail,
      });
    if (b.spawnError) return couldNot(`docker could not start: ${b.spawnError}`, 'docker', { command });
    if (b.exitCode !== 0) {
      const env = classifyDockerFailure(text);
      if (env)
        return couldNot(
          `the build could not finish (${env.environment}): ${buildFailureSummary(text).split('\n').pop() ?? ''}`,
          env.environment,
          { command, outputTail: tail },
        );
      const message = buildFailureSummary(text);
      return {
        ...base,
        name,
        outcome: 'failed',
        reason: 'the image does not build',
        durationMs: 0,
        command,
        outputTail: tail,
        failing: [{ file: dockerfile, name: 'build', message }],
      };
    }
    try {
      imageId = readFileSync(iidfile, 'utf8').trim() || null;
    } catch {
      imageId = null;
    }
    if (!imageId)
      return couldNot('the build finished without an image id', 'docker', { command, outputTail: tail });
    const failing: PostMergeImageResult['failing'] = [];
    let sizeBytes: number | null = null;
    const insp = await cli.run(['image', 'inspect', '-f', '{{.Size}}', imageId], {
      timeoutMs: 60_000,
      signal: i.signal,
    });
    if (insp.exitCode === 0 && /^\d+$/.test(insp.output.trim())) sizeBytes = Number(insp.output.trim());
    else if (im.maxSizeMb !== undefined)
      return couldNot(
        'the size of the built image could not be read, so the size limit was not checked',
        'docker',
        {
          command,
          outputTail: tail,
        },
      );
    if (im.maxSizeMb !== undefined && sizeBytes !== null && sizeBytes > im.maxSizeMb * 1024 * 1024)
      failing.push({
        file: 'image size',
        name: `size limit ${im.maxSizeMb} MB`,
        message: `the image is ${Math.round(sizeBytes / 1024 / 1024)} MB`,
      });
    for (const [n, c] of im.checks.entries()) {
      const dir = join(tmp, 'check', String(n));
      const mounts: string[] = [];
      for (const f of [c.script, ...c.files]) {
        const src = resolve(i.checkout, f);
        if (
          !isInside(i.checkout, src) ||
          !existsSync(src) ||
          lstatSync(src).isSymbolicLink() ||
          !lstatSync(src).isFile()
        ) {
          failing.push({
            file: f,
            name: `check ${c.name}`,
            message: `${f} is not a regular file of the repository`,
          });
          continue;
        }
        const dest = join(dir, f);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(src, dest);
        mounts.push('-v', `${dest}:/aom-check/${f}:ro`);
      }
      if (failing.some((x) => x.name === `check ${c.name}`)) continue;
      const cname = `aom-pm-${i.runId.slice(0, 8)}-${n}`;
      const r = await cli.run(
        [
          'run',
          '--rm',
          '--name',
          cname,
          '--label',
          label,
          '--network',
          'none',
          '--pull',
          'never',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--pids-limit',
          '1024',
          '--memory',
          '4g',
          '--entrypoint',
          c.shell,
          ...mounts,
          imageId,
          `/aom-check/${c.script}`,
          ...c.args,
        ],
        { timeoutMs: c.timeoutMin * 60_000, signal: i.signal },
      );
      if (r.timedOut || r.aborted) {
        await cli.run(['rm', '-f', cname], { timeoutMs: 60_000 }).catch(() => undefined);
        return couldNot(
          r.aborted ? 'the run was stopped' : `check ${c.name} ran past ${c.timeoutMin} minutes`,
          r.aborted ? null : 'timeout',
          { command, sizeBytes },
        );
      }
      if (r.exitCode !== 0) {
        const o = stripAnsi(r.output);
        const env = classifyDockerFailure(o);
        if (env && r.exitCode === 125)
          return couldNot(`check ${c.name} could not run (${env.environment})`, env.environment, {
            command,
            sizeBytes,
          });
        failing.push({
          file: c.script,
          name: `check ${c.name}`,
          message: redactSecrets(o.trim().slice(-POST_MERGE_MESSAGE_MAX)),
        });
      }
    }
    if (failing.length > 0)
      return {
        ...base,
        name,
        outcome: 'failed',
        reason: `${failing.length} problem${failing.length === 1 ? '' : 's'} found in the built image`,
        durationMs: 0,
        command,
        sizeBytes,
        failing: failing.slice(0, 10),
        outputTail: tail,
      };
    return { ...base, name, outcome: 'passed', reason: null, durationMs: 0, command, sizeBytes };
  } finally {
    await cleanupImage(cli, imageId, label, i.cacheGb ?? 20);
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Removes the image, anything labelled for this run, and trims the build cache. Never throws. */
export async function cleanupImage(
  cli: DockerCli,
  imageId: string | null,
  label: string,
  cacheGb: number,
): Promise<void> {
  const q = async (argv: string[]) => {
    try {
      return await cli.run(argv, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
  };
  const ids = await q(['container', 'ls', '-aq', '--filter', `label=${label}`]);
  const list = ids?.exitCode === 0 ? ids.output.split(/\s+/).filter(Boolean) : [];
  if (list.length) await q(['container', 'rm', '-f', ...list]);
  if (imageId) await q(['image', 'rm', '-f', imageId]);
  await q(['builder', 'prune', '-f', '--keep-storage', `${cacheGb}gb`]);
}

/** At runner start: remove what a crashed post-merge run left behind. */
export async function cleanupLeftovers(cli: DockerCli): Promise<void> {
  const f = `label=${POST_MERGE_IMAGE_LABEL}`;
  const run = async (argv: string[]) => {
    try {
      return await cli.run(argv, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
  };
  const c = await run(['container', 'ls', '-aq', '--filter', f]);
  const cs = c?.exitCode === 0 ? c.output.split(/\s+/).filter(Boolean) : [];
  if (cs.length) await run(['container', 'rm', '-f', ...cs]);
  const im = await run(['image', 'ls', '-q', '--filter', f]);
  const is = im?.exitCode === 0 ? im.output.split(/\s+/).filter(Boolean) : [];
  if (is.length) await run(['image', 'rm', '-f', ...is]);
}
