import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DevopsAuditEntry, IpcRpcResponse, MaintenanceAction } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { DeliveryService } from '../src/delivery/service.ts';
import { redactCommand } from '../src/devops/guard.ts';
import type { MaintenanceScope } from '../src/maintenance/deps.ts';
import { maintenanceVaultFile, vaultFileRequest } from '../src/maintenance/vault-file.ts';
import { MAINTENANCE_WORDS } from '../src/policy/maintenance.ts';
import { recordMaintenanceAction } from '../src/policy/maintenance-log.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const ORG = '11111111-1111-4111-8111-111111111111';

function scope(on: { value: boolean }) {
  const logged: Array<{ command: string; m: MaintenanceAction }> = [];
  const s: MaintenanceScope = {
    orgId: ORG,
    refusal: () =>
      on.value ? null : 'the maintenance permission is off for this organization on this computer',
    log: (command, m) => logged.push({ command, m }),
  };
  return { s, logged };
}

function setup(o: { on?: boolean; path?: string; folder?: string; vaultHere?: boolean } = {}) {
  const work = tmp();
  writeFileSync(join(work, 'GW2-07.md'), '# Involvement levels\n\nPlain text.\n');
  const vault = tmp();
  const on = { value: o.on ?? true };
  const { s, logged } = scope(on);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const uploads: string[] = [];
  const deps = {
    scope: s,
    roots: [work],
    rpc: async (method: string, params: Record<string, unknown>): Promise<IpcRpcResponse> => {
      calls.push({ method, params });
      return {
        ok: true,
        result: {
          uploadId: 'u1',
          vaultId: 'v1',
          vaultName: 'GuildwiseHQ',
          folder: o.folder ?? 'projects/gwp',
          path: o.path ?? 'projects/gwp/docs/GW2-07.md',
        },
      };
    },
    http: {
      uploadDocument: async (id: string) => {
        uploads.push(id);
        return { id: 'd1', url: 'https://x/documents/d1', result: 'created' };
      },
    } as never,
    withVault: <T>(id: string, fn: (dir: string) => Promise<T>) =>
      o.vaultHere === false || id !== 'v1' ? null : fn(vault),
    gitFacts: () => ({ branch: 'guildwise/gwp-346', commit: '1a2b3c4d5e' }),
  };
  const req = vaultFileRequest({
    file: join(work, 'GW2-07.md'),
    project: 'gwp',
    to: 'docs/GW2-07.md',
    card: 'gwp-346',
  });
  return { deps, req, calls, uploads, logged, on, vault, work };
}

describe('aom maintenance vault-file', () => {
  it('with the grant on: asks the server, uploads and logs queued with target, path, size and source', async () => {
    const t = setup();
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok).toBe(true);
    expect(t.calls.map((c) => c.method)).toEqual(['maintenance.vault_file.begin']);
    expect(t.calls[0]?.params).toMatchObject({
      project: 'GWP',
      to: 'docs/GW2-07.md',
      title: 'GW2-07',
      card: 'GWP-346',
    });
    expect(t.uploads).toEqual(['u1']);
    expect(t.logged).toHaveLength(1);
    expect(t.logged[0]?.m).toMatchObject({
      action: 'vault.document.write',
      target: 'vault GuildwiseHQ (GWP)',
      path: 'projects/gwp/docs/GW2-07.md',
      result: 'queued',
      documentId: 'd1',
      source: { card: 'GWP-346', file: 'GW2-07.md', branch: 'guildwise/gwp-346', commit: '1a2b3c4d5e' },
    });
    expect(t.logged[0]?.m.size).toBeGreaterThan(0);
    expect(t.logged[0]?.command).toContain('projects/gwp/docs/GW2-07.md');
    // the log does not claim the vault write itself: that follows on this computer
    expect(t.logged[0]?.command).toContain('document created; the vault write is queued for this computer');
    expect(t.logged[0]?.command).not.toMatch(/\bwrote\b/);
    expect(r.ok && r.result).toContain('the vault write is queued for this computer');
  });

  it.each([
    ['updated', 'document updated', 'Updated'],
    ['unchanged', 'already holds this file', 'nothing changed'],
  ] as const)('passes the server result %s on to the log and the answer', async (result, detail, said) => {
    const t = setup();
    t.deps.http = {
      uploadDocument: async () => ({ id: 'd1', url: 'https://x/documents/d1', result }),
    } as never;
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok && r.result).toContain(said);
    expect(t.logged).toHaveLength(1);
    expect(t.logged[0]?.m.result).toBe(result === 'updated' ? 'queued' : 'unchanged');
    expect(t.logged[0]?.command).toContain(detail);
  });

  it('a replace logs the document and both versions', async () => {
    const t = setup();
    t.deps.http = {
      uploadDocument: async () => ({
        id: 'd1',
        url: 'https://x/documents/d1',
        result: 'updated',
        previousVersion: 1,
        version: 2,
      }),
    } as never;
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(t.logged).toHaveLength(1);
    expect(t.logged[0]?.m).toMatchObject({
      result: 'queued',
      documentId: 'd1',
      fromVersion: 1,
      toVersion: 2,
    });
    expect(t.logged[0]?.command).toContain('version 1 -> 2');
    expect(r.ok && r.result).toContain('version 1 -> 2');
  });

  it('a created document logs no earlier version, an unchanged one its current version', async () => {
    const t = setup();
    await maintenanceVaultFile(t.req, t.deps);
    expect(t.logged[0]?.m.fromVersion).toBeUndefined();
    t.deps.http = {
      uploadDocument: async () => ({ id: 'd1', url: 'u', result: 'unchanged', version: 3 }),
    } as never;
    await maintenanceVaultFile(t.req, t.deps);
    expect(t.logged[1]?.m).toMatchObject({ result: 'unchanged', toVersion: 3 });
  });

  it('a failed upload is logged as failed with the path', async () => {
    const t = setup();
    t.deps.http = {
      uploadDocument: async () => {
        throw new Error('projects/gwp/docs/GW2-07.md is a stored file: changing it needs the owner');
      },
    } as never;
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok).toBe(false);
    expect(t.logged[0]?.m).toMatchObject({ result: 'failed', path: 'projects/gwp/docs/GW2-07.md' });
    expect(t.logged[0]?.command).toContain('could not store');
  });

  it('with the grant off: refused with the plain words, nothing sent, one refused entry', async () => {
    const t = setup({ on: false });
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r).toEqual({ ok: false, error: MAINTENANCE_WORDS.refusedVault });
    expect(t.calls).toEqual([]);
    expect(t.uploads).toEqual([]);
    expect(t.logged.map((l) => l.m.result)).toEqual(['refused']);
  });

  it('switched off between the ticket and the upload: no upload', async () => {
    const t = setup();
    const rpc = t.deps.rpc;
    t.deps.rpc = async (m, p) => {
      const r = await rpc(m, p);
      t.on.value = false;
      return r;
    };
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok).toBe(false);
    expect(t.uploads).toEqual([]);
    expect(t.logged.map((l) => l.m.result)).toEqual(['refused']);
  });

  it.each([
    '../x.md',
    '/etc/x.md',
    'projects/gwp/../../x.md',
    'projects/other/docs/x.md',
    'projects/gwp/docs/.claude/x.md',
    'projects/gwp/.claude/settings.json',
    '.claude/settings.json',
    'projects/gwp/.mcp.json',
    'projects/gwp/docs/.mcp.json',
    '.mcp.json',
    'projects/gwp/docs/.env',
    'projects/gwp/delivery/x.md',
  ])('refuses a server answer naming %s and logs it, nothing uploaded', async (path) => {
    const t = setup({ path });
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toContain('refusing the path');
    expect(t.uploads).toEqual([]);
    expect(t.logged[0]?.m).toMatchObject({ result: 'refused', path });
  });

  it('refuses a symlink on the way in this computer’s clone', async () => {
    const t = setup();
    mkdirSync(join(t.vault, 'projects'), { recursive: true });
    const outside = tmp();
    symlinkSync(outside, join(t.vault, 'projects', 'gwp'));
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok === false && r.error).toContain('symlink');
    expect(t.uploads).toEqual([]);
    expect(t.logged[0]?.m.result).toBe('refused');
  });

  it('refuses a symlinked file target inside docs/ in this computer’s clone', async () => {
    const t = setup();
    mkdirSync(join(t.vault, 'projects', 'gwp', 'docs'), { recursive: true });
    const outside = tmp();
    writeFileSync(join(outside, 'x.md'), 'x');
    symlinkSync(join(outside, 'x.md'), join(t.vault, 'projects', 'gwp', 'docs', 'GW2-07.md'));
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok === false && r.error).toContain('symlink');
    expect(t.uploads).toEqual([]);
    expect(t.logged[0]?.m).toMatchObject({ result: 'refused', path: 'projects/gwp/docs/GW2-07.md' });
  });

  it('refuses a vault that is not on this computer (another organization’s vault id) and logs it', async () => {
    const t = setup({ vaultHere: false });
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r.ok === false && r.error).toContain('not on this computer');
    expect(t.uploads).toEqual([]);
    expect(t.logged[0]?.m.result).toBe('refused');
  });

  it('passes the server refusal on (another organization) and logs it', async () => {
    const t = setup();
    t.deps.rpc = async () => ({ ok: false, error: 'project GWP not found' });
    const r = await maintenanceVaultFile(t.req, t.deps);
    expect(r).toEqual({ ok: false, error: 'project GWP not found' });
    expect(t.logged[0]?.m.result).toBe('refused');
  });

  it('refuses a file outside the shift folders', async () => {
    const t = setup();
    const r = await maintenanceVaultFile({ ...t.req, file: '/etc/hostname' }, t.deps);
    expect(r.ok).toBe(false);
    expect(t.calls).toEqual([]);
    expect(t.logged[0]?.m.result).toBe('refused');
  });
});

describe('recordMaintenanceAction', () => {
  const m: MaintenanceAction = {
    action: 'delivery.file.write',
    target: 'delivery GWP',
    path: 'projects/gwp/delivery/',
    result: 'written',
  };

  it('writes the log line and sends it only to a server that takes it; the command is redacted', () => {
    const logFile = join(tmp(), 'logs', 'devops-audit.jsonl');
    const sent: DevopsAuditEntry[][] = [];
    const e = recordMaintenanceAction(
      {
        orgId: ORG.toUpperCase(),
        sessionRef: 's1',
        shiftKind: 'devops',
        rule: 'maintenance:delivery.file.write',
        command: 'wrote --password=hunter2',
        maintenance: m,
      },
      {
        logFile,
        send: (x) => sent.push(x),
        redact: redactCommand,
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
    );
    expect(e).toMatchObject({
      kind: 'maintenance',
      orgId: ORG,
      decision: 'allowed',
      at: '2026-12-20T10:00:00.000Z',
    });
    expect(readFileSync(logFile, 'utf8')).not.toContain('hunter2');
    expect(sent).toHaveLength(1);
    recordMaintenanceAction(
      {
        orgId: ORG,
        sessionRef: 's1',
        rule: 'maintenance:delivery.file.write',
        command: 'x',
        maintenance: { ...m, result: 'refused' },
      },
      { logFile, send: null, redact: redactCommand },
    );
    expect(sent).toHaveLength(1);
    const lines = readFileSync(logFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1] as string).decision).toBe('refused');
  });
});

describe('aom recipe save under the maintenance permission', () => {
  function service() {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const saved: string[][] = [];
    const svc = new DeliveryService({
      vaults: {
        exclusive: async () => {
          throw new Error('no inspect in this test');
        },
        saveDelivery: async (cmd: { files: Array<{ path: string }> }) => {
          saved.push(cmd.files.map((f) => f.path));
          return { changed: true, committed: true, commit: 'abc123', pushed: true, paused: false };
        },
      } as never,
      rpc: async (_s, method, params) => {
        calls.push({ method, params });
        return {
          ok: true,
          result:
            params.phase === 'begin'
              ? { projectId: 'p1', vault: { vaultId: 'v1', storage: 'git', folder: 'projects/gwp' } }
              : { hash: 'h', status: 'observed' },
        };
      },
    });
    return { svc, calls, saved };
  }
  const scratch = (extra?: string) => {
    const d = tmp();
    writeFileSync(join(d, 'recipe.yaml'), 'version: 1\n');
    if (extra) {
      mkdirSync(join(d, extra.split('/')[0] as string), { recursive: true });
      writeFileSync(join(d, extra), '{}');
    }
    return d;
  };

  it('without the permission: no flag sent and nothing logged (as today)', async () => {
    const t = service();
    const r = await t.svc.save('s1', { project: 'gwp', dir: scratch() });
    expect(r.ok).toBe(true);
    expect(t.calls.every((c) => !('maintenance' in c.params))).toBe(true);
    // a `.claude` file is not checked outside the permission (unchanged behaviour)
    const r2 = await t.svc.save('s1', { project: 'gwp', dir: scratch('.claude/settings.json') });
    expect(r2.ok).toBe(true);
  });

  it('with the permission: the flag on begin and done, and one written entry', async () => {
    const t = service();
    const { s, logged } = scope({ value: true });
    const r = await t.svc.save('s1', { project: 'gwp', dir: scratch() }, s);
    expect(r.ok).toBe(true);
    expect(t.calls.map((c) => c.params.maintenance)).toEqual([true, true]);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.m).toMatchObject({
      action: 'delivery.file.write',
      target: 'delivery GWP',
      path: 'projects/gwp/delivery/',
      files: 1,
      result: 'written',
      vaultCommit: 'abc123',
    });
  });

  it('with the permission: agent settings in the folder are refused and logged', async () => {
    const t = service();
    const { s, logged } = scope({ value: true });
    const r = await t.svc.save('s1', { project: 'gwp', dir: scratch('.claude/settings.json') }, s);
    expect(r.ok === false && r.error).toContain('never written into a vault');
    expect(t.saved).toEqual([]);
    expect(logged[0]?.m.result).toBe('refused');
  });

  it('with the permission: a .mcp.json in the folder is refused and logged', async () => {
    const t = service();
    const { s, logged } = scope({ value: true });
    const d = scratch();
    writeFileSync(join(d, '.mcp.json'), '{}');
    const r = await t.svc.save('s1', { project: 'gwp', dir: d }, s);
    expect(r.ok).toBe(false);
    expect(t.saved).toEqual([]);
    expect(logged[0]?.m.result).toBe('refused');
  });

  it('switched off before the save: nothing saved', async () => {
    const t = service();
    const on = { value: true };
    const { s, logged } = scope(on);
    const rpc = t.calls;
    const svc = t.svc;
    on.value = false;
    const r = await svc.save('s1', { project: 'gwp', dir: scratch() }, s);
    expect(r.ok === false && r.error).toContain(MAINTENANCE_WORDS.refusedDelivery);
    expect(t.saved).toEqual([]);
    expect(rpc).toHaveLength(1);
    expect(logged[0]?.m.result).toBe('refused');
  });
});
