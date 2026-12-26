import { describe, expect, it } from 'vitest';
import { oneShotServiceNames, ProbeComposeFileSchema } from '../src/index.ts';

const svc = (name: string, more: Record<string, unknown> = {}) => ({ name, ...more });

describe('oneShotServiceNames', () => {
  it('a service with restart "no" is one-time', () => {
    expect([...oneShotServiceNames([svc('app'), svc('migrate', { restart: 'no' })])]).toEqual(['migrate']);
  });

  it('a service another one waits for until it completes is one-time, even without a restart key', () => {
    const names = oneShotServiceNames([
      svc('app', {
        dependsOn: [
          { service: 'init', condition: 'service_completed_successfully' },
          { service: 'db', condition: 'service_healthy' },
          { service: 'cache' },
        ],
      }),
      svc('init'),
      svc('db'),
      svc('cache'),
    ]);
    expect([...names]).toEqual(['init']);
  });

  it('a service without a restart key and without such a dependant is long-running', () => {
    expect(oneShotServiceNames([svc('app'), svc('proxy', { dependsOn: [{ service: 'app' }] })]).size).toBe(0);
  });

  it('restart always, unless-stopped and on-failure are long-running', () => {
    const names = oneShotServiceNames([
      svc('a', { restart: 'always' }),
      svc('b', { restart: 'unless-stopped' }),
      svc('c', { restart: 'on-failure:3' }),
    ]);
    expect(names.size).toBe(0);
  });

  it('the probe model accepts the new fields and still reads a report without them', () => {
    const withFields = ProbeComposeFileSchema.parse({
      path: '/srv/shop/compose.yaml',
      services: [
        { name: 'migrate', restart: 'no' },
        { name: 'app', dependsOn: [{ service: 'migrate', condition: 'service_completed_successfully' }] },
      ],
    });
    expect([...oneShotServiceNames(withFields.services)]).toEqual(['migrate']);
    const old = ProbeComposeFileSchema.parse({ path: '/srv/shop/compose.yaml', services: [{ name: 'app' }] });
    expect(old.services[0]?.restart).toBeUndefined();
    expect(old.services[0]?.dependsOn).toBeUndefined();
  });
});
