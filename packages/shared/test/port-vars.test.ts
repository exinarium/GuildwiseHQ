import { describe, expect, it } from 'vitest';
import {
  apiServiceOf,
  describePortVariables,
  detectHardcodedPorts,
  envPortVariables,
  envUrls,
  fixedPorts,
  RunServiceSchema,
  servicePortVariables,
  serviceVarPrefix,
  webServiceOf,
} from '../src/runs/index.ts';

const svc = (o: Record<string, unknown>) =>
  RunServiceSchema.parse({ repoId: '00000000-0000-4000-8000-000000000001', cmd: ['x'], ...o });

const SERVER = { name: 'server', ports: [{ name: 'http', port: 4600 }] };
const WEB = { name: 'web', ports: [{ name: 'web', port: 5173 }] };

describe('port variables', () => {
  it('makes variable prefixes', () => {
    expect(serviceVarPrefix('web-ui')).toBe('WEB_UI');
    expect(serviceVarPrefix('3d')).toBe('_3D');
  });

  it('finds the web and API services', () => {
    expect(webServiceOf([SERVER, WEB])?.name).toBe('web');
    expect(apiServiceOf([SERVER, WEB])?.name).toBe('server');
    const odd = [
      { name: 'x', ports: [{ name: 'api', port: 1 }] },
      { name: 'y', ports: [{ name: 'ui', port: 2 }] },
    ];
    expect(apiServiceOf(odd)?.name).toBe('x');
    expect(webServiceOf(odd)?.name).toBe('y');
  });

  it('builds the environment variables and URLs', () => {
    const v = envPortVariables([SERVER, WEB]);
    expect(v).toMatchObject({
      SERVER_PORT: '4600',
      WEB_PORT: '5173',
      API_PORT: '4600',
      WEB_WEB_PORT: '5173',
      BASE_URL: 'http://localhost:5173',
      API_URL: 'http://localhost:4600',
    });
    expect(servicePortVariables(WEB, [SERVER, WEB]).PORT).toBe('5173');
    expect(servicePortVariables(SERVER, [SERVER, WEB]).PORT).toBe('4600');
  });

  it('falls back between BASE_URL and API_URL', () => {
    expect(envUrls([SERVER])).toEqual({ baseUrl: 'http://localhost:4600', apiUrl: 'http://localhost:4600' });
    expect(envUrls([])).toEqual({ baseUrl: null, apiUrl: null });
  });

  it('describes the variables for the Your app page', () => {
    const names = describePortVariables([
      svc({ name: 'server', ports: [{ name: 'http', default: 4600, envVar: 'AOM_PORT' }] }),
      svc({ name: 'web', ports: [{ name: 'web', default: 5173 }] }),
    ]).map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining(['PORT', 'WEB_PORT', 'API_PORT', 'BASE_URL', 'API_URL', 'AOM_PORT']),
    );
  });
});

describe('hard-coded ports', () => {
  const web = (cmd: string[], extra: Record<string, unknown> = {}) =>
    svc({ name: 'web', cmd, ports: [{ name: 'web', default: 5173, envVar: 'WEB_PORT' }], ...extra });

  it('flags literal ports in commands', () => {
    for (const cmd of [
      ['vite', '--port', '5173'],
      ['vite', '--port=5173'],
      ['sh', '-c', 'PORT=4600 node server.js'],
      ['vite', '-p', '5173'],
      ['serve', 'localhost:5173'],
      ['serve', '5173'],
    ])
      expect(detectHardcodedPorts([web(cmd)]).length, cmd.join(' ')).toBeGreaterThan(0);
  });

  it('does not flag templates or unrelated numbers', () => {
    for (const cmd of [
      ['vite', '--port', '${port}'],
      ['sh', '-c', 'PORT=$PORT node server.js'],
      ['vite', '--port=${WEB_PORT}'],
      ['vite', '-p', '8'],
      ['node', 'x.js', '--retries', '3'],
    ])
      expect(detectHardcodedPorts([web(cmd)]), cmd.join(' ')).toEqual([]);
  });

  it('flags env values and health checks', () => {
    const hits = detectHardcodedPorts([
      web(['vite'], {
        env: { API_PROXY_TARGET: 'http://127.0.0.1:4600', WEB_PORT: '5173', OTHER: '5173' },
        health: { kind: 'http', url: 'http://localhost:5173/' },
      }),
    ]);
    expect(hits.map((h) => `${h.where}:${h.port}`).sort()).toEqual(
      ['env:4600', 'env:5173', 'health:5173'].sort(),
    );
    expect(detectHardcodedPorts([web(['vite'], { health: { kind: 'tcp', port: 5173 } })])).toHaveLength(1);
    expect(
      detectHardcodedPorts([web(['vite'], { health: { kind: 'http', url: 'http://localhost:${port}/' } })]),
    ).toEqual([]);
  });

  it('knows which ports cannot move', () => {
    expect(fixedPorts(web(['vite']))).toEqual([]);
    expect(fixedPorts(web(['vite', '--port', '5173']))).toHaveLength(1);
    expect(fixedPorts(svc({ name: 'db', cmd: ['pg'], ports: [{ name: 'pg', default: 5432 }] }))).toHaveLength(
      1,
    );
  });
});
