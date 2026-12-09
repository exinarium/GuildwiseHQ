import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostMergeImageJob } from '@aom/shared';
import { PostMergeImageJobSchema } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dockerfileInputs } from '../src/checks/dockerfile-inputs.ts';
import {
  classifyDockerFailure,
  cleanupLeftovers,
  type DockerCli,
  runImageBuilds,
  touchedImages,
} from '../src/checks/post-merge-images.ts';
import type { Captured } from '../src/checks/run.ts';

const REPO = '11111111-1111-4111-8111-111111111111';
const DOCKERFILE = `FROM node:22 AS build
COPY package.json ./
COPY src ./src
RUN npm ci

FROM node:22 AS runtime
COPY --from=build /app/dist ./dist

FROM node:22 AS other
COPY docs ./docs
`;

const job = (over: Partial<PostMergeImageJob> = {}): PostMergeImageJob =>
  PostMergeImageJobSchema.parse({
    name: 'app image',
    repoId: REPO,
    source: { from: 'dockerfile', target: 'runtime' },
    sinceSha: 'abc',
    ...over,
  });

const cap = (o: Partial<Captured>): Captured => ({
  output: '',
  capped: false,
  exitCode: 0,
  timedOut: false,
  aborted: false,
  ...o,
});

describe('dockerfileInputs and touchedImages', () => {
  const files = { read: (p: string) => (p === 'Dockerfile' ? DOCKERFILE : null) };
  it('follows the stage closure of the target', () => {
    const i = dockerfileInputs({
      dockerfileText: DOCKERFILE,
      dockerfile: 'Dockerfile',
      context: '.',
      target: 'runtime',
      buildContexts: {},
    });
    expect(i.patterns).toContain('src');
    expect(i.patterns).not.toContain('docs');
    expect(i.wholeContext).toBe(false);
  });
  it('a Dockerfile change touches the image', () => {
    expect(touchedImages([job()], () => ['Dockerfile'], files)).toHaveLength(1);
  });
  it('a copied-in file touches the image', () => {
    expect(touchedImages([job()], () => ['src/a/b.ts'], files)).toHaveLength(1);
  });
  it('an unrelated file or a stage outside the target touches nothing', () => {
    expect(touchedImages([job()], () => ['README.md', 'docs/x.md'], files)).toHaveLength(0);
  });
  it('COPY . . makes any file touch the image', () => {
    const f = { read: () => 'FROM a\nCOPY . .\n' };
    expect(
      touchedImages(
        [
          job({
            source: {
              from: 'dockerfile',
              dockerfile: 'Dockerfile',
              context: '.',
              buildArgs: {},
              buildContexts: {},
            },
          }),
        ],
        () => ['README.md'],
        f,
      ),
    ).toHaveLength(1);
  });
  it('a .dockerignore d file does not count', () => {
    const f = {
      read: (p: string) =>
        p === 'Dockerfile' ? 'FROM a\nCOPY . .\n' : p === '.dockerignore' ? '*.md\n!keep.md\n' : null,
    };
    const im = job({
      source: {
        from: 'dockerfile',
        dockerfile: 'Dockerfile',
        context: '.',
        buildArgs: {},
        buildContexts: {},
      },
    });
    expect(touchedImages([im], () => ['notes.md'], f)).toHaveLength(0);
    expect(touchedImages([im], () => ['keep.md'], f)).toHaveLength(1);
  });
  it('paths replace the detection; an unknown range counts as touched', () => {
    expect(touchedImages([job({ paths: ['apps/video/**'] })], () => ['src/a.ts'], files)).toHaveLength(0);
    expect(touchedImages([job({ paths: ['apps/video/**'] })], () => ['apps/video/a.ts'], files)).toHaveLength(
      1,
    );
    expect(touchedImages([job()], () => null, files)).toHaveLength(1);
  });
  it('a compose image is touched by its file', () => {
    const c = job({ source: { from: 'compose', file: 'deploy/compose.yml', service: 'web' } });
    expect(touchedImages([c], () => ['deploy/compose.yml'], files)).toHaveLength(1);
    expect(touchedImages([c], () => ['src/a.ts'], files)).toHaveLength(0);
  });
  it('a root .dockerignore change touches an image with the root context', () => {
    const f = { read: (p: string) => (p === 'Dockerfile' ? 'FROM a\nCOPY src ./src\n' : null) };
    const im = job({
      source: {
        from: 'dockerfile',
        dockerfile: 'Dockerfile',
        context: '.',
        buildArgs: {},
        buildContexts: {},
      },
    });
    expect(touchedImages([im], () => ['.dockerignore'], f)).toHaveLength(1);
  });
});

describe('classifyDockerFailure', () => {
  it('tells the environment from a real failure', () => {
    expect(classifyDockerFailure('write: no space left on device')?.environment).toBe('disk');
    expect(classifyDockerFailure('Cannot connect to the Docker daemon at unix:///x')?.environment).toBe(
      'docker',
    );
    expect(classifyDockerFailure('#7 RUN pip install\nERROR: process did not complete')).toBeNull();
  });
});

describe('runImageBuilds', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pmi-'));
    writeFileSync(join(dir, 'Dockerfile'), DOCKERFILE);
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts/check.sh'), 'exit 0\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const fake = (answer: (argv: string[]) => Partial<Captured>) => {
    const calls: string[][] = [];
    const cli: DockerCli = {
      run: async (argv) => {
        calls.push(argv);
        if (argv[0] === 'build') {
          const ix = argv.indexOf('--iidfile');
          writeFileSync(argv[ix + 1] as string, 'sha256:abc\n');
        }
        return cap(answer(argv));
      },
    };
    return { cli, calls };
  };
  const input = (cli: DockerCli, images: PostMergeImageJob[], over: Record<string, unknown> = {}) => ({
    images,
    checkout: dir,
    head: 'deadbeef',
    runId: '22222222-2222-4222-8222-222222222222',
    allowDocker: true,
    localDockerOff: () => [],
    docker: cli,
    waitIdle: async () => undefined,
    changed: () => ['Dockerfile'],
    logDir: join(dir, 'log'),
    tmpRoot: join(dir, 'tmp'),
    ...over,
  });
  const ok = (argv: string[]) =>
    argv[0] === 'info'
      ? { output: '27.0 /nonexistent-root' }
      : argv[0] === 'image' && argv[1] === 'inspect'
        ? { output: '1048576' }
        : {};

  it('builds without push or tag, passes, and cleans up', async () => {
    const { cli, calls } = fake(ok);
    const [r] = await runImageBuilds(input(cli, [job({ maxSizeMb: 10 })]));
    expect(r?.outcome).toBe('passed');
    expect(r?.sizeBytes).toBe(1048576);
    const build = calls.find((c) => c[0] === 'build') as string[];
    expect(build).toEqual(expect.arrayContaining(['--iidfile', '--target', 'runtime']));
    for (const bad of ['-t', '--tag', '--push', '--output', '--secret', '--ssh'])
      expect(build).not.toContain(bad);
    expect(calls.some((c) => c[0] === 'image' && c[1] === 'rm' && c.includes('sha256:abc'))).toBe(true);
    expect(calls.some((c) => c[0] === 'builder' && c[1] === 'prune')).toBe(true);
  });
  it('builds nothing when the merge touched no image', async () => {
    const { cli, calls } = fake(ok);
    expect(await runImageBuilds(input(cli, [job()], { changed: () => ['README.md'] }))).toEqual([]);
    expect(calls).toHaveLength(0);
  });
  it('skips with the reason, without any docker call, when Docker is off', async () => {
    const { cli, calls } = fake(ok);
    const [r] = await runImageBuilds(input(cli, [job()], { allowDocker: false }));
    expect(r?.outcome).toBe('skipped');
    expect(r?.reason).toMatch(/Branch code may use Docker/);
    expect(calls).toHaveLength(0);
  });
  it('a failing build is a failure with a stable identity, and is still cleaned up', async () => {
    const { cli, calls } = fake((a) =>
      a[0] === 'build'
        ? {
            exitCode: 1,
            output: '#5 [build 3/3] RUN npm ci\n#5 ERROR: npm failed\nERROR: process did not complete',
          }
        : ok(a),
    );
    const [r] = await runImageBuilds(input(cli, [job()]));
    expect(r?.outcome).toBe('failed');
    expect(r?.failing[0]).toMatchObject({ file: 'Dockerfile', name: 'build' });
    expect(r?.failing[0]?.message).toMatch(/RUN npm ci/);
    expect(calls.some((c) => c[0] === 'builder' && c[1] === 'prune')).toBe(true);
  });
  it('out of disk and a dead daemon are could-not-run', async () => {
    const a = fake((x) =>
      x[0] === 'build' ? { exitCode: 1, output: 'write: no space left on device' } : ok(x),
    );
    expect((await runImageBuilds(input(a.cli, [job()])))[0]).toMatchObject({
      outcome: 'could_not_run',
      environment: 'disk',
    });
    const b = fake((x) =>
      x[0] === 'info' ? { exitCode: 1, output: 'Cannot connect to the Docker daemon' } : ok(x),
    );
    expect((await runImageBuilds(input(b.cli, [job()])))[0]).toMatchObject({
      outcome: 'could_not_run',
      environment: 'docker',
    });
  });
  it('a size over the limit fails the image', async () => {
    const { cli } = fake((a) =>
      a[0] === 'image' && a[1] === 'inspect' ? { output: String(900 * 1024 * 1024) } : ok(a),
    );
    const [r] = await runImageBuilds(input(cli, [job({ maxSizeMb: 600 })]));
    expect(r?.outcome).toBe('failed');
    expect(r?.failing[0]).toMatchObject({ file: 'image size', name: 'size limit 600 MB' });
  });
  it('a failing check runs in the image with no network and fails it', async () => {
    const im = job({
      checks: [
        { name: 'weights', script: 'scripts/check.sh', args: [], files: [], shell: 'sh', timeoutMin: 5 },
      ],
    });
    const { cli, calls } = fake((a) =>
      a[0] === 'run' ? { exitCode: 1, output: 'found model.gguf' } : ok(a),
    );
    const [r] = await runImageBuilds(input(cli, [im]));
    expect(r?.outcome).toBe('failed');
    expect(r?.failing[0]).toMatchObject({ file: 'scripts/check.sh', name: 'check weights' });
    const run = calls.find((c) => c[0] === 'run') as string[];
    expect(run).toEqual(
      expect.arrayContaining(['--network', 'none', '--pull', 'never', '--cap-drop', 'ALL']),
    );
  });
});

describe('cleanupLeftovers', () => {
  it('removes labelled containers and images a crashed run left behind', async () => {
    const calls: string[][] = [];
    const cli: DockerCli = {
      run: async (argv) => {
        calls.push(argv);
        if (argv[0] === 'container' && argv[1] === 'ls') return cap({ output: 'c1\nc2\n' });
        if (argv[0] === 'image' && argv[1] === 'ls') return cap({ output: 'i1\n' });
        return cap({});
      },
    };
    await cleanupLeftovers(cli);
    expect(calls).toContainEqual(['container', 'rm', '-f', 'c1', 'c2']);
    expect(calls).toContainEqual(['image', 'rm', '-f', 'i1']);
  });
  it('never throws when Docker is missing', async () => {
    const calls: string[][] = [];
    await cleanupLeftovers({
      run: async (argv) => {
        calls.push(argv);
        throw new Error('no docker');
      },
    });
    expect(calls.every((c) => c[1] === 'ls')).toBe(true);
  });
});

describe('compose images', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pmc-'));
    mkdirSync(join(dir, 'deploy'));
    mkdirSync(join(dir, 'svc'));
    writeFileSync(join(dir, 'deploy/compose.yml'), 'services: {}\n');
    writeFileSync(join(dir, 'svc/Dockerfile'), 'FROM node:22\nCOPY app ./app\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const cj = (build: unknown) => JSON.stringify({ services: { web: build === undefined ? {} : { build } } });
  const composeJob = () => job({ source: { from: 'compose', file: 'deploy/compose.yml', service: 'web' } });
  const fakeC = (compose: Partial<Captured>) => {
    const calls: string[][] = [];
    const cli: DockerCli = {
      run: async (argv) => {
        calls.push(argv);
        if (argv[0] === 'compose') return cap(compose);
        if (argv[0] === 'build') writeFileSync(argv[argv.indexOf('--iidfile') + 1] as string, 'sha256:abc\n');
        if (argv[0] === 'info') return cap({ output: '27.0 /nonexistent-root' });
        if (argv[0] === 'image' && argv[1] === 'inspect') return cap({ output: '1024' });
        return cap({});
      },
    };
    return { cli, calls };
  };
  const input = (cli: DockerCli, changed: string[]) => ({
    images: [composeJob()],
    checkout: dir,
    head: 'h',
    runId: '22222222-2222-4222-8222-222222222222',
    allowDocker: true,
    localDockerOff: () => [],
    docker: cli,
    waitIdle: async () => undefined,
    changed: () => changed,
    logDir: join(dir, 'log'),
    tmpRoot: join(dir, 'tmp'),
  });

  it('resolves the build section and builds it as a Dockerfile source when the compose file changed', async () => {
    const { cli, calls } = fakeC({
      output: cj({
        context: join(dir, 'svc'),
        dockerfile: 'Dockerfile',
        target: 'prod',
        args: { A: '1', B: null },
        additional_contexts: { shared: join(dir, 'deploy') },
      }),
    });
    const [r] = await runImageBuilds(input(cli, ['deploy/compose.yml']));
    expect(r?.outcome).toBe('passed');
    const build = calls.find((c) => c[0] === 'build') as string[];
    expect(build).toEqual(
      expect.arrayContaining(['--target', 'prod', '--build-arg', 'A=1', join(dir, 'svc/Dockerfile')]),
    );
    expect(build).not.toContain('B=null');
    expect(build).toContain(`shared=${join(dir, 'deploy')}`);
  });
  it('a file the resolved build copies in builds the image, an unrelated file does not', async () => {
    const compose = { output: cj({ context: join(dir, 'svc') }) };
    const a = fakeC(compose);
    expect((await runImageBuilds(input(a.cli, ['svc/app/x.ts']))).map((x) => x.outcome)).toEqual(['passed']);
    const b = fakeC(compose);
    expect(await runImageBuilds(input(b.cli, ['README.md']))).toEqual([]);
    expect(b.calls.some((c) => c[0] === 'build')).toBe(false);
  });
  it('a service with no build section, or a remote context, fails the image', async () => {
    const none = await runImageBuilds(input(fakeC({ output: cj(undefined) }).cli, ['deploy/compose.yml']));
    expect(none[0]?.outcome).toBe('failed');
    expect(none[0]?.failing[0]).toMatchObject({ file: 'deploy/compose.yml', name: 'build' });
    expect(none[0]?.failing[0]?.message).toContain('no build section');
    const remote = fakeC({ output: cj({ context: 'https://example.com/x.git' }) });
    const r = await runImageBuilds(input(remote.cli, ['deploy/compose.yml']));
    expect(r[0]?.outcome).toBe('failed');
    expect(remote.calls.some((c) => c[0] === 'build')).toBe(false);
  });
  it('a compose file that does not parse fails; docker compose missing could not run', async () => {
    const bad = await runImageBuilds(
      input(fakeC({ exitCode: 1, output: 'yaml: line 3: did not find expected key' }).cli, [
        'deploy/compose.yml',
      ]),
    );
    expect(bad[0]?.outcome).toBe('failed');
    const gone = await runImageBuilds(
      input(fakeC({ exitCode: 1, output: "docker: 'compose' is not a docker command" }).cli, [
        'deploy/compose.yml',
      ]),
    );
    expect(gone[0]?.outcome).toBe('could_not_run');
  });
});

describe('size limit without a readable size', () => {
  it('could not run, not a silent pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pms-'));
    try {
      writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\n');
      const cli: DockerCli = {
        run: async (argv) => {
          if (argv[0] === 'build')
            writeFileSync(argv[argv.indexOf('--iidfile') + 1] as string, 'sha256:abc\n');
          if (argv[0] === 'info') return cap({ output: '27.0 /nonexistent-root' });
          if (argv[0] === 'image' && argv[1] === 'inspect')
            return cap({ exitCode: 1, output: 'no such image' });
          return cap({});
        },
      };
      const [r] = await runImageBuilds({
        images: [
          job({
            maxSizeMb: 10,
            source: {
              from: 'dockerfile',
              dockerfile: 'Dockerfile',
              context: '.',
              buildArgs: {},
              buildContexts: {},
            },
          }),
        ],
        checkout: dir,
        head: 'h',
        runId: '22222222-2222-4222-8222-222222222222',
        allowDocker: true,
        localDockerOff: () => [],
        docker: cli,
        waitIdle: async () => undefined,
        changed: () => ['Dockerfile'],
        logDir: join(dir, 'log'),
        tmpRoot: join(dir, 'tmp'),
      });
      expect(r?.outcome).toBe('could_not_run');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
