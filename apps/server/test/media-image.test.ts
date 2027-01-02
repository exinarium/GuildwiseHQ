import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The help-video image and the HTTPS proxy image (media/Dockerfile, default target and target proxy): digest-pinned
// bases, patched Caddy dependencies, the Alpine upgrade, the proxy's module list, and the recipe label that makes
// scripts/media-changed.sh rebuild the media image when anything but the videos changes.
const root = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');
const dockerfile = read('media/Dockerfile');
const lines = dockerfile.split('\n').filter((l) => !l.trim().startsWith('#'));
// Global ARGs (before the first FROM) resolved in FROM lines, as Docker does.
const globalArgs = new Map<string, string>();
for (const l of lines.slice(
  0,
  lines.findIndex((x) => /^FROM\s/i.test(x)),
)) {
  const m = /^ARG\s+(\w+)=(\S+)\s*$/.exec(l);
  if (m) globalArgs.set(m[1] ?? '', m[2] ?? '');
}
const resolveArgs = (l: string): string =>
  l.replace(/\$\{(\w+)\}/g, (_, k: string) => globalArgs.get(k) ?? `\${${k}}`);
const froms = lines.filter((l) => /^FROM\s/i.test(l)).map(resolveArgs);
const stageNames = froms.map((f) => /\sAS\s+(\S+)\s*$/i.exec(f)?.[1]).filter((n): n is string => !!n);

/** The instructions of the stage named `name` (from its FROM to the next FROM). */
function stage(name: string): string[] {
  const start = lines.findIndex((l) => new RegExp(`^FROM\\s.*\\sAS\\s+${name}\\s*$`, 'i').test(l));
  if (start < 0) throw new Error(`no stage ${name}`);
  const next = lines.findIndex((l, i) => i > start && /^FROM\s/i.test(l));
  return lines.slice(start, next < 0 ? undefined : next);
}
const finalStage = stage(stageNames.at(-1) ?? '').map(resolveArgs);

/** Compares two Go module versions (v1.2.3, v0.58.1-0.2026..., v1.2.3+incompatible): <0, 0, >0. */
function cmpVersion(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/, '')
      .split(/[-+]/)[0]
      ?.split('.')
      .map((n) => Number(n)) ?? [];
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

describe('media/Dockerfile', () => {
  it('pins every FROM by digest (or builds on an earlier stage)', () => {
    expect(froms.length).toBeGreaterThanOrEqual(5);
    for (const f of froms) {
      const base = /^FROM\s+(\S+)/.exec(f)?.[1] ?? '';
      if (stageNames.slice(0, froms.indexOf(f)).includes(base)) continue;
      expect(f).toMatch(/^FROM\s+\S+@sha256:[0-9a-f]{64}(\s|$)/);
    }
  });

  it('keeps the help-video server as the default (last) target', () => {
    expect(stageNames.at(-1)).toBe('media');
  });

  it('builds the proxy target from the same base, upgraded, with the proxy binary', () => {
    const proxy = stage('proxy').map(resolveArgs);
    expect(proxy[0]).toMatch(/^FROM\s+caddy:2\.11\.9-alpine@sha256:[0-9a-f]{64}\s+AS proxy$/);
    expect(proxy[0]?.split(/\s+/)[1]).toBe(finalStage[0]?.split(/\s+/)[1]);
    const upgrade = proxy.findIndex((l) => /^RUN\s+apk upgrade --no-cache\s*$/.test(l));
    const copy = proxy.findIndex((l) => /^COPY\s+--from=caddy-proxy\s+\S+\s+\/usr\/bin\/caddy\s*$/.test(l));
    expect(upgrade).toBeGreaterThan(0);
    expect(copy).toBeGreaterThan(upgrade);
    expect(stage('caddy-proxy')[0]).toMatch(/^FROM\s+caddy\s+AS caddy-proxy$/);
  });

  it('upgrades the Alpine packages and then puts the built Caddy over the upstream binary', () => {
    const upgrade = finalStage.findIndex((l) => /^RUN\s+apk upgrade --no-cache\s*$/.test(l));
    const copy = finalStage.findIndex((l) => /^COPY\s+--from=caddy\s+\S+\s+\/usr\/bin\/caddy\s*$/.test(l));
    expect(upgrade).toBeGreaterThan(0);
    expect(copy).toBeGreaterThan(upgrade);
    // the final stage stays the upstream caddy image (Caddyfile, CMD, MIME types) and keeps both labels
    expect(finalStage[0]).toMatch(/^FROM\s+caddy:2\.11\.9-alpine@sha256:/);
    expect(finalStage.join('\n')).toMatch(/LABEL org\.guildwise\.media-hash="\$\{MEDIA_HASH\}"/);
    expect(finalStage.join('\n')).toMatch(/LABEL org\.guildwise\.media-recipe="\$\{MEDIA_RECIPE\}"/);
  });

  it('builds Caddy with Go 1.27.5 or newer, the local toolchain only and a read-only module graph', () => {
    const caddy = stage('caddy');
    const tag = /^FROM\s+golang:(\d+\.\d+\.\d+)-/.exec(caddy[0] ?? '');
    expect(tag).not.toBeNull();
    expect(cmpVersion(`v${tag?.[1]}`, 'v1.27.5')).toBeGreaterThanOrEqual(0);
    const env = caddy.join('\n');
    expect(env).toMatch(/GOTOOLCHAIN=local/);
    expect(env).toMatch(/GOFLAGS=-mod=readonly/);
    expect(env).toMatch(/go mod verify/);
    // -s -w only: no upx or other stripping that drops the buildinfo Trivy reads
    expect(env).toMatch(/-ldflags='-s -w'/);
  });
});

describe('media/caddy/go.mod', () => {
  const gomod = read('media/caddy/go.mod');
  const required = new Map<string, string>();
  for (const m of gomod.matchAll(/^\s*(?:require\s+)?([a-z0-9.\-/]+\.[a-z]+\/\S+)\s+(v\S+)/gm))
    required.set(m[1] ?? '', m[2] ?? '');

  // The fix minimums from the 1.10.0 Trivy run (fixable findings) and the otel set they pull in,
  // raised to the OpenTelemetry 1.48.0 release (December 2026 OTLP exporter fixes).
  const MINIMUMS: [string, string][] = [
    ['github.com/caddyserver/caddy/v2', 'v2.11.9'],
    ['golang.org/x/net', 'v0.64.0'],
    ['golang.org/x/crypto', 'v0.59.0'],
    ['go.opentelemetry.io/otel', 'v1.48.0'],
    ['go.opentelemetry.io/otel/sdk', 'v1.48.0'],
    ['go.opentelemetry.io/otel/sdk/metric', 'v1.48.0'],
    ['go.opentelemetry.io/otel/trace', 'v1.48.0'],
    ['go.opentelemetry.io/otel/metric', 'v1.48.0'],
    ['go.opentelemetry.io/otel/log', 'v1.48.0'],
    ['go.opentelemetry.io/otel/sdk/log', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlptrace', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc', 'v0.24.0'],
    ['go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp', 'v0.24.0'],
    ['go.opentelemetry.io/otel/exporters/stdout/stdoutlog', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/stdout/stdoutmetric', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/stdout/stdouttrace', 'v1.48.0'],
    ['go.opentelemetry.io/otel/exporters/prometheus', 'v0.70.0'],
    ['go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', 'v0.73.0'],
    ['go.opentelemetry.io/contrib/exporters/autoexport', 'v0.73.0'],
    ['go.opentelemetry.io/contrib/bridges/prometheus', 'v0.73.0'],
    ['go.opentelemetry.io/contrib/propagators/autoprop', 'v0.73.0'],
    ['go.opentelemetry.io/contrib/propagators/aws', 'v1.48.0'],
    ['go.opentelemetry.io/contrib/propagators/b3', 'v1.48.0'],
    ['go.opentelemetry.io/contrib/propagators/jaeger', 'v1.48.0'],
    ['go.opentelemetry.io/contrib/propagators/ot', 'v1.48.0'],
  ];

  it.each(MINIMUMS)('requires %s at %s or newer', (mod, min) => {
    const have = required.get(mod);
    expect(have, `${mod} is not in go.mod`).toBeDefined();
    expect(cmpVersion(have as string, min), `${mod} ${have} < ${min}`).toBeGreaterThanOrEqual(0);
  });

  it('commits go.sum next to it', () => {
    expect(read('media/caddy/go.sum')).toMatch(/^github\.com\/caddyserver\/caddy\/v2 v2\.11\.9 h1:/m);
  });
});

describe('media/caddy/proxy/main.go', () => {
  // Only what deploy/Caddyfile (and the UAT edge Caddyfile) use; scripts/check-proxy-image.sh proves they still load.
  const ALLOWED = [
    'github.com/caddyserver/caddy/v2/cmd',
    'github.com/caddyserver/caddy/v2/caddyconfig/caddyfile',
    'github.com/caddyserver/caddy/v2/caddyconfig/httpcaddyfile',
    'github.com/caddyserver/caddy/v2/modules/caddyevents',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/encode',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/encode/gzip',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/encode/zstd',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/headers',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/requestbody',
    'github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy',
    'github.com/caddyserver/caddy/v2/modules/caddypki',
    'github.com/caddyserver/caddy/v2/modules/caddytls',
    'github.com/caddyserver/caddy/v2/modules/caddytls/standardstek',
    'github.com/caddyserver/caddy/v2/modules/filestorage',
    'github.com/caddyserver/caddy/v2/modules/logging',
  ];

  it('imports exactly the modules the proxy needs (no standard bundle)', () => {
    const src = read('media/caddy/proxy/main.go');
    const imports = [...src.matchAll(/^\s*(?:\w+\s+|_\s+)?"([^"]+)"\s*$/gm)].map((m) => m[1]);
    expect([...imports].sort()).toEqual([...ALLOWED].sort());
  });
});

describe('build-manifest.mjs --recipe-hash', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'media-recipe-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const copy = join(tmp, 'media');
  cpSync(resolve(root, 'media'), copy, {
    recursive: true,
    filter: (src) => !src.startsWith(resolve(root, 'media/videos')),
  });
  const recipe = (): string =>
    execFileSync('node', [resolve(root, 'media/build-manifest.mjs'), copy, '--recipe-hash'], {
      encoding: 'utf8',
    }).trim();

  it('changes when a file under media/caddy/ changes, and ignores videos/ and .DS_Store', () => {
    const before = recipe();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    mkdirSync(join(copy, 'videos'), { recursive: true });
    writeFileSync(join(copy, 'videos', 'extra.vtt'), 'WEBVTT\n');
    writeFileSync(join(copy, 'caddy', '.DS_Store'), 'x');
    expect(recipe()).toBe(before);
    writeFileSync(join(copy, 'caddy', 'go.mod'), `${readFileSync(join(copy, 'caddy', 'go.mod'), 'utf8')}\n`);
    expect(recipe()).not.toBe(before);
  });

  it('changes when .dockerignore changes', () => {
    const before = recipe();
    writeFileSync(join(copy, '.dockerignore'), 'videos/manifest.json\n**/.DS_Store\n*.tmp\n');
    expect(recipe()).not.toBe(before);
  });
});

describe('scripts/media-changed.sh', () => {
  const hash = (args: string[]): string =>
    execFileSync('node', [resolve(root, 'media/build-manifest.mjs'), ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  const mediaHash = hash(['media/videos', '--hash']);
  const recipeHash = hash(['media', '--recipe-hash']);

  // A stub `docker` that answers `docker image inspect --format ...` with the labels given in the environment.
  const bin = mkdtempSync(join(tmpdir(), 'media-changed-'));
  afterAll(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/sh\ncase "$*" in\n  *media-recipe*) printf "%s\\n" "$STUB_RECIPE" ;;\n  *media-hash*) printf "%s\\n" "$STUB_HASH" ;;\nesac\n',
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const run = (labels: { STUB_HASH: string; STUB_RECIPE: string }) => {
    const r = spawnSync('bash', [resolve(root, 'scripts/media-changed.sh'), 'aom-media:test'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...labels },
    });
    return { status: r.status, last: r.stdout.trim().split('\n').pop() };
  };

  it('says changed when the videos match but the recipe differs', () => {
    expect(run({ STUB_HASH: mediaHash, STUB_RECIPE: 'f'.repeat(64) })).toEqual({
      status: 0,
      last: 'changed',
    });
  });

  it('says changed when the videos match but the image has no recipe label (a 1.10.0 image)', () => {
    expect(run({ STUB_HASH: mediaHash, STUB_RECIPE: '' })).toEqual({ status: 0, last: 'changed' });
  });

  it('says changed when the recipe matches but the videos differ', () => {
    expect(run({ STUB_HASH: '0'.repeat(64), STUB_RECIPE: recipeHash })).toEqual({
      status: 0,
      last: 'changed',
    });
  });

  it('says unchanged only when both labels match', () => {
    expect(run({ STUB_HASH: mediaHash, STUB_RECIPE: recipeHash })).toEqual({ status: 1, last: 'unchanged' });
  });
});
