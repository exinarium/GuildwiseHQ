import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { pairWithServer, parseOfficeFlags } from '../src/pair-request.ts';
import { addPairing, entryConfigPath, loadIndex } from '../src/pairings.ts';
import { FakeServer } from './fake-server.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const WS = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
const body = { code: 'ABCD-EFGH', name: 'Desk', platform: 'win32', hostname: 'h', runnerVersion: 't' };

describe('pair --office', () => {
  it('reads the flags: none is full, a reason needs --office, only known reasons', () => {
    expect(parseOfficeFlags({})).toBeUndefined();
    expect(parseOfficeFlags({ office: true })).toEqual({});
    expect(parseOfficeFlags({ office: true, officeReason: 'no_admin' })).toEqual({ reason: 'no_admin' });
    expect(() => parseOfficeFlags({ officeReason: 'no_admin' })).toThrow(/needs --office/);
    expect(() => parseOfficeFlags({ office: true, officeReason: 'bios' })).toThrow(/must be one of/);
  });

  it('tells the server the mode and reason, and writes office mode to the config', async () => {
    const server = await FakeServer.start({
      pairResponse: () => ({ status: 200, body: { workstationId: WS, runnerToken: 'aomr_x' } }),
    });
    try {
      const root = tmp('aom-office-');
      const out = await pairWithServer({
        root,
        server: server.url,
        code: body.code,
        name: 'Desk',
        body,
        office: { reason: 'virtualization_off' },
      });
      expect(server.pairRequests[0]).toMatchObject({ mode: 'office', officeReason: 'virtualization_off' });
      const cfg = loadConfig(out.added.configPath);
      expect(cfg.mode).toBe('office');
      expect(cfg.officeReason).toBe('virtualization_off');
    } finally {
      await server.close();
    }
  });

  it('a full pairing sends no office fields and ends an earlier office mode (the upgrade path)', async () => {
    const root = tmp('aom-office-');
    const server = await FakeServer.start({
      pairResponse: () => ({
        status: 200,
        body: { workstationId: WS, runnerToken: 'aomr_y', relinked: true },
      }),
    });
    try {
      addPairing(root, {
        serverUrl: server.url,
        label: 'Desk',
        workstationId: WS,
        runnerToken: 'aomr_old',
        mode: 'office',
        officeReason: 'no_admin',
      });
      const entry = loadIndex(root).pairings[0];
      if (!entry) throw new Error('no pairing');
      expect(loadConfig(entryConfigPath(root, entry)).mode).toBe('office');
      await pairWithServer({ root, server: server.url, code: body.code, name: 'Desk', body });
      expect(server.pairRequests[0]?.mode).toBeUndefined();
      const cfg = loadConfig(entryConfigPath(root, entry));
      expect(cfg.mode).toBe('full');
      expect(cfg.officeReason).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});
