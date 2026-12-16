import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportPairingProof, pairWithServer, readPairingProof } from '../src/pair-request.ts';
import { addPairing, loadIndex } from '../src/pairings.ts';
import { FakeServer } from './fake-server.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The upgrade from office work only: the Windows installer asks the native office runner for its pairing proof and hands
 * it to the Linux runner's `pair --previous-file`, so the Linux runner (a different data directory) re-links the SAME
 * workstation instead of making a new one.
 */
const OFFICE_WS = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
const OWN_WS = '019e3f6a-7b1c-7a2d-8c3e-0123456789d1';
const body = { code: 'ABCD-EFGH', name: 'Desk (WSL2)', platform: 'linux', hostname: 'h', runnerVersion: 't' };

function officeRoot(serverUrl: string) {
  const root = tmp('aom-office-root-');
  addPairing(root, {
    serverUrl,
    label: 'DESK',
    workstationId: OFFICE_WS,
    runnerToken: 'aomr_office',
    mode: 'office',
    officeReason: 'no_admin',
  });
  return root;
}

describe('handing the office pairing over to the full runner', () => {
  it('writes the proof for this server only, readable by this user only', () => {
    const root = officeRoot('https://gw.example.com');
    const out = join(tmp('aom-proof-'), 'proof.json');
    expect(exportPairingProof(root, 'https://gw.example.com/', 'DESK', out)).toBe(true);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({
      serverUrl: 'https://gw.example.com',
      workstationId: OFFICE_WS,
      runnerToken: 'aomr_office',
    });
    if (process.platform !== 'win32') expect(statSync(out).mode & 0o777).toBe(0o600);
    const other = join(tmp('aom-proof-'), 'proof.json');
    expect(exportPairingProof(root, 'https://other.example.com', 'DESK', other)).toBe(false);
    expect(existsSync(other)).toBe(false);
    expect(exportPairingProof(tmp('aom-empty-'), 'https://gw.example.com', 'DESK', other)).toBe(false);
  });

  it('reads a proof once and deletes it; a proof for another server or a broken one proves nothing', () => {
    const dir = tmp('aom-proof-');
    const f = join(dir, 'p.json');
    writeFileSync(
      f,
      JSON.stringify({
        serverUrl: 'https://gw.example.com',
        workstationId: OFFICE_WS,
        runnerToken: 'aomr_office',
      }),
    );
    expect(readPairingProof(f, 'https://gw.example.com/')).toEqual({
      workstationId: OFFICE_WS,
      runnerToken: 'aomr_office',
    });
    expect(existsSync(f)).toBe(false);
    writeFileSync(
      f,
      JSON.stringify({ serverUrl: 'https://other.example.com', workstationId: OFFICE_WS, runnerToken: 'x' }),
    );
    expect(readPairingProof(f, 'https://gw.example.com')).toBeUndefined();
    expect(existsSync(f)).toBe(false);
    writeFileSync(f, 'not json');
    expect(readPairingProof(f, 'https://gw.example.com')).toBeUndefined();
    expect(existsSync(f)).toBe(false);
    expect(readPairingProof(join(dir, 'missing.json'), 'https://gw.example.com')).toBeUndefined();
  });

  it('pairs with the handed-over workstation as previous when this data directory has none, and deletes the file', async () => {
    const server = await FakeServer.start({
      pairResponse: (req) => ({
        status: 200,
        body: { workstationId: req.previous?.workstationId, runnerToken: 'aomr_fresh', relinked: true },
      }),
    });
    try {
      const office = officeRoot(server.url);
      const proof = join(tmp('aom-proof-'), 'proof.json');
      expect(exportPairingProof(office, server.url, 'DESK', proof)).toBe(true);
      const linuxRoot = tmp('aom-linux-root-');
      const out = await pairWithServer({
        root: linuxRoot,
        server: server.url,
        code: body.code,
        name: body.name,
        body,
        previousFile: proof,
      });
      expect(server.pairRequests[0]?.previous).toEqual({
        workstationId: OFFICE_WS,
        runnerToken: 'aomr_office',
      });
      expect(server.pairRequests[0]).not.toHaveProperty('mode');
      expect(out.paired.relinked).toBe(true);
      expect(existsSync(proof)).toBe(false);
      const index = loadIndex(linuxRoot);
      expect(index.pairings).toHaveLength(1);
      expect(index.pairings[0]?.workstationId).toBe(OFFICE_WS);
    } finally {
      await server.close();
    }
  });

  it("keeps this data directory's own pairing over a handed-over one", async () => {
    const server = await FakeServer.start({
      pairResponse: (req) => ({
        status: 200,
        body: { workstationId: req.previous?.workstationId, runnerToken: 'aomr_fresh', relinked: true },
      }),
    });
    try {
      const linuxRoot = tmp('aom-linux-root-');
      addPairing(linuxRoot, {
        serverUrl: server.url,
        label: body.name,
        workstationId: OWN_WS,
        runnerToken: 'aomr_own',
      });
      const proof = join(tmp('aom-proof-'), 'proof.json');
      expect(exportPairingProof(officeRoot(server.url), server.url, 'DESK', proof)).toBe(true);
      await pairWithServer({
        root: linuxRoot,
        server: server.url,
        code: body.code,
        name: body.name,
        body,
        previousFile: proof,
      });
      expect(server.pairRequests[0]?.previous).toEqual({ workstationId: OWN_WS, runnerToken: 'aomr_own' });
      expect(existsSync(proof)).toBe(false);
    } finally {
      await server.close();
    }
  });
});
