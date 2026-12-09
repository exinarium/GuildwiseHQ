import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCommandLines,
  compileSetup,
  earlierScriptsOf,
  type SetupEnv,
  sshShipEnv,
} from '../src/index.ts';

/**
 * Build on the server with build settings: the argument values travel on the ssh connection's input, so the compiled script
 * (and everything shown from it) holds only names, never a value.
 */

const MARKER = 'MARKER_9f3c';
const LITERAL = "x 'y' $z";

const base = {
  name: 'production',
  label: 'Live site',
  target: 'flow5-server',
  host: 'flow5-server',
  composeFile: '/srv/app/compose.yaml',
  composeProject: 'demo-flow5-remote',
  service: 'demo-server',
  imageName: 'demo-server',
  healthUrl: 'http://192.168.1.13:5500/ready',
};

function env(method: 'ship' | 'build_on_server', app: Record<string, unknown> = {}): SetupEnv {
  const e = sshShipEnv({ ...base, method });
  return { ...e, app: { ...e.app, ...app } } as SetupEnv;
}

const APP_BUILD = {
  target: 'runtime',
  args: [
    { name: 'A', secret: 'S1' },
    { name: 'B', value: LITERAL },
  ],
};
const WORKER = {
  service: 'worker',
  imageName: 'demo-worker',
  build: { args: [{ name: 'TOKEN', secret: 'S2' }] },
};
const CRON = { service: 'cron', imageName: 'demo-cron' };

const issues = (e: unknown) => {
  const r = compileSetup({ environments: [e] });
  return r.ok ? [] : r.issues;
};
const compiled = (e: unknown) => {
  const r = compileSetup({ environments: [e] });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
};
const script = (e: unknown) =>
  (compiled(e).files.find((f) => f.path === 'scripts/production.sh') as { content: string }).content;
const bashOk = (c: string) => spawnSync('bash', ['-n'], { input: c, encoding: 'utf8' }).status === 0;

/** The body of one remote here-document that follows the first line containing `start`. */
function remoteBody(c: string, start: string): string {
  const at = c.indexOf(start);
  expect(at, start).toBeGreaterThan(0);
  const from = c.indexOf('\n', at) + 1;
  return c.slice(from, c.indexOf('\nAOM_REMOTE\n', from));
}

describe('build on the server with build settings: validation', () => {
  it('accepts a secret and a plain argument and a target, for the app and for another part', () => {
    expect(issues(env('build_on_server', { build: APP_BUILD }))).toEqual([]);
    expect(issues(env('build_on_server', { alsoRebuild: [WORKER] }))).toEqual([]);
    expect(issues(env('build_on_server', { build: APP_BUILD, alsoRebuild: [WORKER, CRON] }))).toEqual([]);
    expect(issues(env('build_on_server'))).toEqual([]);
  });

  it('still refuses build settings with copy and no step that builds here', () => {
    const e = env('ship', { build: APP_BUILD });
    const noLocal = { ...e, steps: e.steps.filter((s) => s.kind !== 'build_image_local') };
    expect(issues(noLocal).join()).toMatch(
      /Build settings need a step that builds the image on this computer/,
    );
    expect(issues(noLocal).join()).not.toMatch(/cannot be sent/);
  });
});

describe('build on the server with build settings: the script', () => {
  it('one service: valid bash, values only as names, read from the input on the server', () => {
    const c = script(env('build_on_server', { build: APP_BUILD }));
    expect(bashOk(c)).toBe(true);
    expect(c).not.toContain(MARKER);
    expect(c).toContain('send_build_args_1() {');
    expect(c).toContain(`  builtin printf '%s\\0' "\${S1:-}" 'x '\\''y'\\'' $z'`);
    expect(c).toContain('remote_fed() {');
    expect(c).toContain('remote_fed send_build_args_1 "$APP_DIR"');
    expect(c).toContain("IFS= read -r -d '' val");
    expect(c).not.toContain('--build-arg');
    // the secret appears only as its own name in the feed and in the check, never assigned
    expect(c).not.toMatch(/\bS1=[^\s"]/);
    // no local build override: nothing is built on this computer
    expect(c).not.toContain('write_build_override');
    const body = remoteBody(c, 'remote_fed send_build_args_1');
    // the values are read before anything else can end the remote script
    expect(body.indexOf('read -r -d')).toBeLessThan(body.indexOf('cd "$dir"'));
    expect(body.indexOf('exec </dev/null')).toBeLessThan(body.indexOf('cd "$dir"'));
    expect(body).toContain('for v in AOM_BA_1_1 AOM_BA_1_2; do');
    expect(body).toContain('aom-build.XXXXXX');
    expect(body).not.toContain('aom-deploy.');
    expect(body).toContain('umask 077');
    expect(body).toContain(`printf '      target: "%s"\\n' 'runtime'`);
    expect(body).toContain(`printf '        %s: "\${%s}"\\n' 'A' 'AOM_BA_1_1'`);
    expect(body).toContain(`printf '        %s: "\${%s}"\\n' 'B' 'AOM_BA_1_2'`);
    expect(c).toContain("step 2, service demo-server: the server could not build it; nothing was switched'");
  });

  it('the secret is checked before the first step, naming it and not its value, and not in a dry run', () => {
    const c = script(env('build_on_server', { build: APP_BUILD }));
    const check = c.indexOf('[ -n "${S1:-}" ] || die');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(c.indexOf('\n# step 1'));
    expect(c.lastIndexOf('if [ "$DRY_RUN" != 1 ]; then', check)).toBeGreaterThan(0);
    expect(c).toContain(
      'the build argument A needs the secret S1, which is not set on this computer; nothing was changed',
    );
  });

  it('several services: each has its own feed and reads only its own names; a part without settings is unchanged', () => {
    const plain = script(
      env('build_on_server', { alsoRebuild: [{ service: 'worker', imageName: 'demo-worker' }, CRON] }),
    );
    const c = script(env('build_on_server', { build: APP_BUILD, alsoRebuild: [WORKER, CRON] }));
    expect(bashOk(c)).toBe(true);
    expect(c).toContain('send_build_args_1() {');
    expect(c).toContain('send_build_args_2() {');
    expect(c).not.toContain('send_build_args_3');
    expect(c).toContain(`  builtin printf '%s\\0' "\${S2:-}"`);
    const one = remoteBody(c, 'remote_fed send_build_args_1');
    const two = remoteBody(c, 'remote_fed send_build_args_2');
    expect(one).toContain('for v in AOM_BA_1_1 AOM_BA_1_2; do');
    expect(one).not.toContain('AOM_BA_2_');
    expect(two).toContain('for v in AOM_BA_2_1; do');
    expect(two).not.toContain('AOM_BA_1_');
    // cron has no build settings: exactly the lines of the plain several-services script
    const cronCall = (s: string) => {
      const at = s.indexOf('remote "$APP_DIR" "$COMPOSE_FILE" "$SERVICE_3"');
      return s.slice(at, s.indexOf('\nAOM_REMOTE\n', at));
    };
    expect(cronCall(c)).toBe(cronCall(plain));
    expect(c).toContain('[ -n "${S1:-}" ] || die');
    expect(c).toContain('[ -n "${S2:-}" ] || die');
    expect(c).toContain('step 2, service worker: the build argument TOKEN needs the secret S2');
  });

  it('a target only: plain remote, no feed and no read', () => {
    const c = script(env('build_on_server', { build: { target: 'runtime' } }));
    expect(bashOk(c)).toBe(true);
    expect(c).not.toContain('send_build_args_');
    expect(c).not.toContain('remote_fed');
    expect(c).not.toContain('read -r -d');
    expect(c).toContain(`printf '      target: "%s"\\n' 'runtime'`);
    expect(c).toContain('aom-build.XXXXXX');
  });

  it('a dry run sends no value: it shows the masked command and only checks the compose file', () => {
    const c = script(env('build_on_server', { build: APP_BUILD }));
    const step = c.slice(c.indexOf('# step 2'));
    const dry = step.slice(0, step.indexOf('\nelse\n'));
    expect(dry).toContain('would ');
    expect(dry).toContain('A=****');
    expect(dry).not.toContain('remote_fed');
    expect(dry).toContain('"$DRY_RUN"');
  });

  it('without build settings every build-on-server script is as before', () => {
    for (const e of [
      env('build_on_server'),
      env('build_on_server', { alsoRebuild: [{ service: 'worker', imageName: 'demo-worker' }] }),
    ]) {
      const c = script(e);
      for (const word of ['send_build_args', 'remote_fed', 'aom-build.', 'read -r -d'])
        expect(c).not.toContain(word);
    }
  });
});

describe('build on the server with build settings: what is shown', () => {
  it('buildCommandLines: one line per service, the secret masked, the literal in full', () => {
    const lines = buildCommandLines(env('build_on_server', { build: APP_BUILD, alsoRebuild: [WORKER] }));
    expect(lines.map((l) => l.service)).toEqual(['demo-server', 'worker']);
    expect(lines[0]?.text).toContain('(on the server)');
    expect(lines[0]?.text).toContain('target runtime');
    expect(lines[0]?.text).toContain(`A=**** B=${LITERAL}`);
    expect(lines[1]?.text).toContain('TOKEN=****');
    const single = buildCommandLines(env('build_on_server', { build: APP_BUILD }));
    expect(single).toHaveLength(1);
    expect(single[0]?.args).toEqual([
      { name: 'A', shown: '****', secret: 'S1' },
      { name: 'B', shown: LITERAL, secret: null },
    ]);
    expect(buildCommandLines(env('build_on_server'))[0]?.text).toContain('no target; no build arguments');
  });

  it('the recipe names the secrets, and there is no earlier script for build on the server', () => {
    const r = compiled(env('build_on_server', { build: APP_BUILD, alsoRebuild: [WORKER] }));
    const all = r.files.map((f) => f.content).join('\n');
    expect(all).toContain('S1');
    expect(all).toContain('S2');
    expect(all).not.toContain(MARKER);
    const e = r.setup.environments[0] as SetupEnv;
    expect(earlierScriptsOf(r.setup, e)).toEqual([]);
  });
});

describe('build on the server with build settings: the channel, run with bash', () => {
  /**
   * The feed, remote_fed and one unit's remote script, with an ssh that runs the remote command here and a docker that only
   * reports what it got: the marker reaches the build's environment and nothing else.
   */
  function harnessRun(c: string, envVars: Record<string, string>, rshLine?: string) {
    const lineOf = (start: string) => c.split('\n').find((l) => l.startsWith(start)) as string;
    const helpers = [lineOf('rquote() {'), lineOf("REMOTE_PRE='")].join('\n');
    const feedsFrom = c.indexOf('send_build_args_1() {');
    const feeds = c.slice(feedsFrom, c.indexOf('\n}\n', c.indexOf('remote_fed() {')) + 3);
    const step = c.slice(c.indexOf('# step 2'));
    const call = step.slice(
      step.indexOf('\nelse\n') + 6,
      step.indexOf('\nAOM_REMOTE\n', step.indexOf('\nelse\n')) + 12,
    );
    const log = mkdtempSync(join(tmpdir(), 'aom-ba-'));
    const harness = [
      'set -euo pipefail',
      'die() { printf "AOM: %s\\n" "$*" >&2; exit 1; }',
      // the ssh: records its argv, runs the remote command here with the same input
      rshLine ?? 'rsh() { printf "%s\\0" "$@" >> "$LOG/argv"; bash -c "$1"; }',
      // a fake docker: image inspect fails, compose build records its argv, override and AOM_BA_* environment
      'mkdir -p "$LOG/bin"',
      `printf '%s\\n' '#!/bin/bash' 'echo "$*" >> "$LOG/docker"' '[ "$1" = image ] && exit 1' '[ "$1 $2" = "compose version" ] && exit 0' 'for a in "$@"; do case "$a" in */build.yml) cp "$a" "$LOG/override"; stat -c %a "$(dirname "$a")" > "$LOG/mode";; esac; done' 'env | grep "^AOM_BA_" | sort > "$LOG/env" || true' 'printf %s "\${AOM_BA_1_1:-}" > "$LOG/ba11"' '[ -z "\${FAIL_BUILD:-}" ] || exit 1' > "$LOG/bin/docker"`,
      'chmod +x "$LOG/bin/docker"',
      'export PATH="$LOG/bin:$PATH" TMPDIR="$LOG"',
      'APP_DIR="$LOG"; COMPOSE_FILE="$LOG/compose.yaml"; SERVICE=demo-server; TAG=demo-server:abc; SRC_DEST="$LOG/src"; COMPOSE_PROJECT=demo',
      helpers,
      feeds,
      call,
    ].join('\n');
    const r = spawnSync('bash', ['-c', harness], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LOG: log, ...envVars },
    });
    const read = (f: string) => (existsSync(join(log, f)) ? readFileSync(join(log, f), 'utf8') : '');
    const leftOver = readdirSync(log).filter((n) => n.startsWith('aom-build.'));
    const out = { code: r.status, output: `${r.stdout}${r.stderr}`, read, leftOver };
    return { ...out, done: () => rmSync(log, { recursive: true, force: true }) };
  }

  const one = () => script(env('build_on_server', { build: APP_BUILD }));

  it('the value reaches the build environment and nothing else; the private folder is gone', () => {
    const r = harnessRun(one(), { S1: MARKER });
    expect(r.code, r.output).toBe(0);
    expect(r.read('env')).toBe(`AOM_BA_1_1=${MARKER}\nAOM_BA_1_2=${LITERAL}\n`);
    const argv = r.read('argv');
    expect(argv).toContain('aom-remote');
    expect(argv).not.toContain(MARKER);
    const b64 = /printf %s (\S+) \|/.exec(argv)?.[1] ?? '';
    expect(b64.length).toBeGreaterThan(0);
    expect(Buffer.from(b64, 'base64').toString()).not.toContain(MARKER);
    expect(r.read('docker')).toContain('build demo-server');
    expect(r.read('docker')).not.toContain(MARKER);
    expect(r.read('override')).toContain('A: "${AOM_BA_1_1}"');
    expect(r.read('override')).toContain('target: "runtime"');
    expect(r.read('override')).not.toContain(MARKER);
    expect(r.read('mode').trim()).toBe('700');
    expect(r.output).not.toContain(MARKER);
    expect(r.leftOver).toEqual([]);
    r.done();
  });

  it('a failed build fails the step naming the service; the private folder is gone', () => {
    const r = harnessRun(one(), { S1: MARKER, FAIL_BUILD: '1' });
    expect(r.code).toBe(1);
    expect(r.output).toContain(
      'step 2, service demo-server: the server could not build it; nothing was switched',
    );
    expect(r.output).not.toContain(MARKER);
    expect(r.leftOver).toEqual([]);
    r.done();
  });

  it('values that do not arrive completely stop before anything is built', () => {
    const r = harnessRun(one(), { S1: MARKER }, 'rsh() { cat >/dev/null; bash -c "$1" </dev/null; }');
    expect(r.code).toBe(1);
    expect(r.output).toContain(
      'the build settings of demo-server did not arrive completely; nothing was built',
    );
    expect(r.read('docker')).toBe('');
    expect(r.output).not.toContain(MARKER);
    r.done();
  });

  it('a value over several lines arrives byte for byte', () => {
    const value = `line one\nline 'two' $HOME\n`;
    const r = harnessRun(one(), { S1: value });
    expect(r.code, r.output).toBe(0);
    expect(r.read('ba11')).toBe(value);
    r.done();
  });
});
