import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { boxedClaudeEnv, boxSandbox, type ModelCredential, modelProxyPlan } from '../src/box/launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The DevOps box of a Claude subscription is unchanged by the move of the box helpers and by the backend routes: what the box
 * gets (the model route, the box's environment, the mount plan of the inner and the outer box, the runner's grant lines, path
 * spellings and the extra denied folders) equals what the code before that change gave. `fixtures/devops-subscription-box.json`
 * was written by this test with the sources of the commit before the change (AOM_WRITE_BOX_SNAPSHOT=1); machine paths are
 * normalised (the node install, the repository, random bearers).
 */

const FIXTURE = join(import.meta.dirname, 'fixtures', 'devops-subscription-box.json');
const REPO = resolve(import.meta.dirname, '..', '..', '..');
const NODE = dirname(dirname(realpathSync(process.execPath)));
const T = '/srv/box-snapshot';

function normal(v: unknown, bearers: string[]): unknown {
  let s = JSON.stringify(v);
  for (const b of bearers) s = s.split(b).join('<bearer>');
  s = s.split(REPO).join('<repo>').split(NODE).join('<node>');
  return JSON.parse(s);
}

/** The model route and the box environment for a subscription credential. */
function route(cred: ModelCredential) {
  const plan = modelProxyPlan(cred);
  const { requestFilter: _f, ...r } = plan.route as unknown as Record<string, unknown>;
  return normal({ route: r, env: plan.env, boxEnv: boxedClaudeEnv(plan, 3128) }, [plan.bearer]);
}

/** Only what the plan derives from its input (system folders differ per computer). */
function plan(level: 'inner' | 'outer') {
  const p = boxSandbox({
    level,
    requestDir: `${T}/request`,
    configDir: `${T}/config/${level}/req`,
    tmp: `${T}/tmp/req`,
    aomReadPaths: [`${T}/bin`],
    plumbingReadPaths: [`${T}/guard`],
    claudeBin: '/usr/bin/true',
    toolchainReadDirs: [`${T}/toolchains`],
    cloneDirs: [`${T}/clones/app`],
    ipcSocket: `${T}/ipc.sock`,
    ...(level === 'outer'
      ? {
          outer: {
            devopsTools: `${T}/devops-tools`,
            cardWorktrees: `${T}/worktrees`,
            realHome: '/home/owner',
          },
        }
      : {}),
    fdBinds: [{ fdIndex: 3, real: `${T}/granted`, writable: true }],
  });
  const keep = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(keep).filter((e) => e !== undefined)
      : x && typeof x === 'object'
        ? Object.fromEntries(Object.entries(x).map(([k, e]) => [k, keep(e)]))
        : typeof x === 'string' && !x.startsWith(T) && x.startsWith('/')
          ? undefined
          : x;
  return keep(p);
}

function snapshot() {
  const t = tmp('aom-box-snapshot-');
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin: '/usr/bin/true', authMode: 'api_key', apiKey: 'sk-ant-test-key' }),
    runnerPaths(join(t, 'data')),
    { home: '/home/owner' } as never,
  );
  const a = adapter as unknown as {
    grantLines(g: unknown, boxHome: string, unavailable?: string): string;
    spellings(p: string): string[];
    grantExtraDeny(): string[];
  };
  const grants = {
    once: [{ real: `${T}/once` }],
    always: [{ real: `${T}/always` }],
    refused: [{ g: `${T}/refused`, reason: 'not inside a folder this computer lets DevOps write in' }],
    existed: [`${T}/always`],
  };
  return normal(
    {
      routes: {
        api_key: route({ kind: 'api_key', apiKey: 'sk-ant-REAL' }),
        oauth_token: route({ kind: 'oauth_token', token: 'oat-REAL' }),
        login: route({ kind: 'login', credentialsFile: `${T}/.credentials.json` }),
        gateway: route({
          kind: 'gateway',
          baseUrl: 'http://127.0.0.1:4000/llm',
          token: 'gw-REAL',
          authStyle: 'bearer',
          source: 'workstation',
        }),
        gatewayOrg: route({
          kind: 'gateway',
          baseUrl: 'https://gateway.example.com/v1/proxy/',
          token: 'gw-ORG-REAL',
          authStyle: 'x-api-key',
          source: 'org',
        }),
      },
      plans: { inner: plan('inner'), outer: plan('outer') },
      grantLines: a.grantLines(grants, `${T}/config/outer/req/home`, 'the Docker gatekeeper is off'),
      grantLinesEmpty: a.grantLines(undefined, `${T}/config/inner/req/home`),
      spellings: a.spellings(`${T}/missing/folder`),
      grantExtraDeny: a.grantExtraDeny(),
    },
    [],
  );
}

describe('the DevOps box of a Claude subscription (T9)', () => {
  it('gives the box the same route, environment, mounts and grant lines as before the change', () => {
    const now = snapshot();
    if (process.env.AOM_WRITE_BOX_SNAPSHOT === '1') {
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, `${JSON.stringify(now, null, 2)}\n`);
    }
    expect(existsSync(FIXTURE)).toBe(true);
    expect(now).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });
});
