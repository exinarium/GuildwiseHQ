import { describe, expect, it } from 'vitest';
import { isPortFree } from '../src/runs/ports.ts';
import { closeServer, freePort, freePorts, listenLoopback } from './helpers.ts';

describe('free loopback ports for tests', () => {
  it('listens on a port the system chose and frees it on close', async () => {
    const { server, port } = await listenLoopback();
    try {
      expect(port).toBeGreaterThan(0);
      expect(server.listening).toBe(true);
      expect(await isPortFree(port)).toBe(false);
    } finally {
      await closeServer(server);
    }
    expect(server.listening).toBe(false);
  });

  it('resolves when a server is closed a second time', async () => {
    const { server } = await listenLoopback();
    await closeServer(server);
    await closeServer(server);
    expect(server.listening).toBe(false);
  });

  it('hands out different ports in one call, each free right after', async () => {
    const ports = await freePorts(3);
    expect(ports).toHaveLength(3);
    expect(new Set(ports).size).toBe(3);
    for (const p of ports) {
      expect(p).toBeGreaterThan(0);
      expect(await isPortFree(p)).toBe(true);
    }
  });

  it('hands out one free port', async () => {
    const p = await freePort();
    expect(Number.isInteger(p)).toBe(true);
    expect(await isPortFree(p)).toBe(true);
  });
});
