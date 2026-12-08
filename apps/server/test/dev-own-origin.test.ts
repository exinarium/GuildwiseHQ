import type { FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkOrigin, checkWsOrigin } from '../src/auth/origin-check.ts';
import { loadConfig } from '../src/config.ts';
import { createTestApp, PASSWORD, type TestApp, uniqueEmail } from './helpers/app.ts';

const post = (origin: string | undefined) =>
  ({
    method: 'POST',
    url: '/api/auth/login',
    headers: origin === undefined ? {} : { origin },
  }) as unknown as FastifyRequest;

const OWN = ['http://127.0.0.1:21150', 'http://localhost:21150'];
const baseEnv = {
  ...process.env,
  AOM_PORT: '21150',
  AOM_PUBLIC_ORIGIN: 'http://localhost:5173',
  AOM_EXTRA_ORIGINS: undefined,
};

describe('own origin in development', () => {
  const dev = loadConfig({ ...baseEnv, NODE_ENV: 'development' });

  it('accepts the server own address on its port for HTTP', () => {
    expect(dev.production).toBe(false);
    for (const o of OWN) expect(() => checkOrigin(dev, post(o))).not.toThrow();
    expect(() => checkOrigin(dev, post('http://localhost:5173'))).not.toThrow();
  });

  it.each([
    'http://127.0.0.1:21151',
    'http://localhost:21151',
    'http://evil.example:21150',
    'http://[::1]:21150',
    'https://127.0.0.1:21150',
    'http://127.0.0.1:21150/',
    'http://127.0.0.1',
  ])('still refuses %s', (o) => {
    expect(() => checkOrigin(dev, post(o))).toThrow(/Origin/);
  });

  it('applies the same rule to WebSocket upgrades', () => {
    for (const o of OWN) expect(checkWsOrigin(dev, o)).toBe(true);
    expect(checkWsOrigin(dev, 'http://127.0.0.1:21151')).toBe(false);
    expect(checkWsOrigin(dev, 'http://evil.example:21150')).toBe(false);
  });

  it('is off when the port is ephemeral (0)', () => {
    const zero = loadConfig({ ...baseEnv, NODE_ENV: 'development', AOM_PORT: '0' });
    for (const o of ['http://127.0.0.1:0', 'http://localhost:0']) {
      expect(() => checkOrigin(zero, post(o))).toThrow(/Origin/);
      expect(checkWsOrigin(zero, o)).toBe(false);
    }
  });
});

describe('own origin in production', () => {
  const prod = loadConfig({
    ...baseEnv,
    NODE_ENV: 'production',
    AOM_SECRET_KEY: 'x'.repeat(48),
    AOM_STEP_UP_WINDOW_SEC: undefined,
    AOM_SUPER_ADMIN_IDLE_SEC: undefined,
    AOM_TWO_FACTOR_KEY: undefined,
    AOM_EXTRA_ORIGINS: 'http://192.168.1.10:4700',
  });

  it('refuses the server own address for HTTP and WebSocket', () => {
    expect(prod.production).toBe(true);
    for (const o of OWN) {
      expect(() => checkOrigin(prod, post(o))).toThrow(/Origin/);
      expect(checkWsOrigin(prod, o)).toBe(false);
    }
  });

  it('keeps the public origin and extra origins exactly as before', () => {
    expect(() => checkOrigin(prod, post('http://localhost:5173'))).not.toThrow();
    expect(() => checkOrigin(prod, post('http://192.168.1.10:4700'))).not.toThrow();
    expect(checkWsOrigin(prod, 'http://localhost:5173')).toBe(true);
    expect(checkWsOrigin(prod, 'http://192.168.1.10:4700')).toBe(true);
  });
});

describe('own origin through the app (development)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ env: { AOM_PORT: '21150' } });
  });
  afterAll(async () => t.close());

  it('lets the proxied own origin log in; another port still gets 403', async () => {
    const email = uniqueEmail();
    await t.createUser(email);
    const login = (origin: string) =>
      t.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin },
        payload: { email, password: PASSWORD },
      });
    expect((await login('http://127.0.0.1:21150')).statusCode).toBe(200);
    expect((await login('http://localhost:21150')).statusCode).toBe(200);
    expect((await login('http://127.0.0.1:21151')).statusCode).toBe(403);
  });
});
