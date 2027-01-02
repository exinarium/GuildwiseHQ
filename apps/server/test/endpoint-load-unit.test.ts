import type { ReportedEndpoint } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../src/db/sql.ts';
import { EndpointLoad, reportedEndpoints } from '../src/dispatcher/endpoint-load.ts';

const WS = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const LOCAL: ReportedEndpoint = { endpoint: '127.0.0.1:8080', uses: [{ scope: 'gateway' }], probe: 'ok' };

/** A fake database: the workstation's report, the owner's limit and the running shifts. */
function db(o: { limit?: number; running?: number; endpoints?: ReportedEndpoint[] }): Queryable {
  return {
    query: (async (text: string) => {
      let r: unknown[] = [];
      if (text.includes('FROM workstations'))
        r = [{ id: WS, runtimes: [{ id: 'direct-model', endpoints: o.endpoints ?? [LOCAL] }] }];
      else if (text.includes('workstation_endpoint_settings'))
        r = o.limit ? [{ workstation_id: WS, endpoint: LOCAL.endpoint, max_shifts: o.limit }] : [];
      else if (text.includes('FROM shifts'))
        r = Array.from({ length: o.running ?? 0 }, (_, i) => ({
          workstation_id: WS,
          runtime: 'claude-code',
          model: 'gateway:qwen3',
          account_key: 'main',
          org_id: ORG,
          ref: `GWP-${i + 1}`,
          agent: 'Ada',
        }));
      return { rows: r, rowCount: r.length } as never;
    }) as Queryable['query'],
  };
}

const gatewayShift = { runtime: 'claude-code', model: 'gateway:qwen3', accountKey: 'main', orgId: ORG };
const cloudShift = { runtime: 'claude-code', model: 'claude-sonnet-4-5', accountKey: 'main', orgId: ORG };

describe('EndpointLoad', () => {
  it('limit 1 by default: a second shift on the same local endpoint is held until the first ends', async () => {
    const free = await EndpointLoad.load(db({}));
    expect(free.held(WS, gatewayShift)).toBe(false);
    free.add(WS, gatewayShift);
    expect(free.held(WS, gatewayShift)).toBe(true);
    const busy = await EndpointLoad.load(db({ running: 1 }));
    expect(busy.held(WS, gatewayShift)).toBe(true);
    expect(busy.endpointOf(WS, gatewayShift)).toEqual({ endpoint: '127.0.0.1:8080', limit: 1 });
    expect(busy.holders(WS, '127.0.0.1:8080')).toEqual([{ ref: 'GWP-1', agent: 'Ada' }]);
  });

  it('limit 2 lets two shifts run at once', async () => {
    const load = await EndpointLoad.load(db({ limit: 2, running: 1 }));
    expect(load.held(WS, gatewayShift)).toBe(false);
    load.add(WS, gatewayShift);
    expect(load.held(WS, gatewayShift)).toBe(true);
  });

  it('never holds a cloud shift, or one on a workstation that reports no local endpoint', async () => {
    const load = await EndpointLoad.load(db({ running: 3 }));
    expect(load.held(WS, cloudShift)).toBe(false);
    expect(load.endpointOf(WS, cloudShift)).toBeNull();
    const none = await EndpointLoad.load(db({ endpoints: [] }));
    expect(none.held(WS, gatewayShift)).toBe(false);
    expect(EndpointLoad.empty().held(WS, gatewayShift)).toBe(false);
  });

  it('a card raised to a gateway model is counted against the endpoint', async () => {
    const load = await EndpointLoad.load(db({ running: 1 }));
    const raised = { ...cloudShift, model: 'gateway:qwen3' };
    expect(load.held(WS, raised)).toBe(true);
  });

  it('reads the endpoints from the direct-model runtime only', () => {
    expect(reportedEndpoints([{ id: 'claude-code', endpoints: [LOCAL] }])).toEqual([]);
    expect(reportedEndpoints([{ id: 'direct-model', endpoints: [LOCAL] }])).toEqual([LOCAL]);
    expect(reportedEndpoints(null)).toEqual([]);
  });
});
