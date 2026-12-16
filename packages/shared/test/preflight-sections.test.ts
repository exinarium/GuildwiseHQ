import { describe, expect, it } from 'vitest';
import {
  checkIdOf,
  HEALTH_SECTIONS,
  OrgHealthResponseSchema,
  PREFLIGHT_CAPABILITY,
  PREFLIGHT_CHECK_IDS,
  PREFLIGHT_SECTION,
  PROTOCOL_VERSION,
  PreflightReportMsgSchema,
  RunnerCommandNameSchema,
  RunnerToServerSchema,
  sectionOfRecord,
  worstState,
} from '../src/index.ts';

describe('preflight sections', () => {
  it('lists the six Settings sections in the drawn order', () => {
    expect(HEALTH_SECTIONS).toEqual(['computers', 'ai', 'code', 'tools', 'devices', 'org']);
  });

  it('maps every check id to a section', () => {
    for (const id of PREFLIGHT_CHECK_IDS) expect(HEALTH_SECTIONS).toContain(PREFLIGHT_SECTION[id]);
    expect(PREFLIGHT_SECTION['git-host-sign-in']).toBe('code');
    expect(PREFLIGHT_SECTION['ai-runtime-sign-in']).toBe('ai');
    expect(PREFLIGHT_SECTION['approval-passkey']).toBe('devices');
    expect(PREFLIGHT_SECTION['docker-daemon']).toBe('tools');
  });

  it('reads the check id of an instance record and sends unknown ids to computers', () => {
    expect(checkIdOf('repo-broken:web')).toBe('repo-broken');
    expect(checkIdOf('sandbox')).toBe('sandbox');
    expect(sectionOfRecord('repo-broken:web')).toBe('code');
    expect(sectionOfRecord('something-new')).toBe('computers');
  });

  it('orders states failed > needs_you > waiting/running > ok', () => {
    expect(worstState([])).toBe('ok');
    expect(worstState(['ok', 'waiting'])).toBe('waiting');
    expect(worstState(['running', 'needs_you', 'ok'])).toBe('needs_you');
    expect(worstState(['needs_you', 'failed', 'waiting'])).toBe('failed');
  });
});

describe('preflight protocol', () => {
  const msg = {
    v: PROTOCOL_VERSION,
    id: 'm1',
    ts: '2026-12-16T10:00:00.000Z',
    type: 'preflight.report',
    version: 1,
    checkedAt: '2026-12-16T10:00:00.000Z',
    checks: [{ id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' }],
  };

  it('parses a report from the runner', () => {
    expect(PreflightReportMsgSchema.parse(msg).checks).toHaveLength(1);
    expect(RunnerToServerSchema.parse(msg).type).toBe('preflight.report');
    expect(RunnerToServerSchema.safeParse({ ...msg, version: 2 }).success).toBe(false);
  });

  it('knows the check command and the capability', () => {
    expect(RunnerCommandNameSchema.parse('preflight.check')).toBe('preflight.check');
    expect(PREFLIGHT_CAPABILITY).toBe('preflight:1');
  });

  it('parses an empty organization health response', () => {
    expect(
      OrgHealthResponseSchema.parse({ computers: [], devices: { phones: 0, watches: 0 } }).computers,
    ).toEqual([]);
  });
});
