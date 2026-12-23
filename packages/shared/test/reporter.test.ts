import { describe, expect, it } from 'vitest';
import {
  type FloorDigest,
  FloorDigestSchema,
  floorDigestIsEmpty,
  floorReportDue,
  holdAgeText,
  isReporterTaskKind,
  isValidTimeZone,
  localParts,
  REPORTER,
  ReportingPrefsSchema,
  renderFloorReportFallback,
  reporterBriefOutcomes,
} from '../src/index.ts';

describe('local time', () => {
  it('reads the date and minutes in the manager zone', () => {
    expect(localParts(new Date('2026-11-10T06:00:00Z'), 'Africa/Johannesburg')).toEqual({
      date: '2026-11-10',
      minutes: 8 * 60,
    });
    expect(localParts(new Date('2026-11-10T06:30:00Z'), 'America/Los_Angeles')).toEqual({
      date: '2026-11-09',
      minutes: 22 * 60 + 30,
    });
    expect(localParts(new Date('2026-11-10T23:30:00Z'), null).date).toBe('2026-11-10');
    expect(localParts(new Date('2026-11-10T23:30:00Z'), 'Not/AZone').date).toBe('2026-11-10');
  });

  it('validates zones', () => {
    expect(isValidTimeZone('Europe/Amsterdam')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });

  it('the floor report is due from dailyAt, once per local day', () => {
    const tz = 'Africa/Johannesburg';
    expect(floorReportDue(new Date('2026-11-10T05:59:00Z'), tz, '08:00', '2026-11-09').due).toBe(false);
    expect(floorReportDue(new Date('2026-11-10T06:00:00Z'), tz, '08:00', '2026-11-09')).toEqual({
      due: true,
      localDate: '2026-11-10',
    });
    expect(floorReportDue(new Date('2026-11-10T09:00:00Z'), tz, '08:00', '2026-11-10').due).toBe(false);
    // a server that was down at 08:00 reports when it is back
    expect(floorReportDue(new Date('2026-11-10T13:00:00Z'), tz, '08:00', '2026-11-09').due).toBe(true);
  });

  it('a brand-new organization waits for the next report time', () => {
    const now = new Date('2026-11-10T12:00:00Z');
    expect(floorReportDue(now, 'UTC', '08:00', null, new Date('2026-11-10T10:00:00Z')).due).toBe(false);
    expect(floorReportDue(now, 'UTC', '08:00', null, new Date('2026-11-09T10:00:00Z')).due).toBe(true);
  });
});

describe('reporter contract', () => {
  it('keeps the owner thresholds in one object', () => {
    expect(REPORTER.loop).toEqual({ failures: 3, windowMinutes: 10 });
    expect(REPORTER.repeatedApproval).toMatchObject({ count: 3, windowHours: 24 });
    expect(REPORTER.blockedHours).toBe(4);
    expect(REPORTER.unclaimedMinutes).toBe(30);
    expect(REPORTER.defaultDailyAt).toBe('08:00');
  });

  it('spend alone does not make a quiet day worth a floor report', () => {
    const d = FloorDigestSchema.parse({
      generatedAt: '2026-11-10T06:00:00.000Z',
      localDate: '2026-11-10',
      since: null,
      phases: [],
      signals: [],
      backingOff: [],
      devopsOpen: [],
      resolvedByBa: [],
      failures: [],
      spend: {
        currency: 'USD',
        sinceMicros: 5_000_000,
        monthMicros: 50_000_000,
        overheadMonthMicros: 0,
        projects: [],
      },
    });
    expect(floorDigestIsEmpty(d)).toBe(true);
  });

  it('prefs and decisions validate', () => {
    expect(ReportingPrefsSchema.safeParse({ dailyAt: '08:00' }).success).toBe(true);
    expect(ReportingPrefsSchema.safeParse({ dailyAt: '8am' }).success).toBe(false);
    // Retired reporter kinds stay valid for replay but have no outcome any more; only the CEO-BA review runs.
    expect(isReporterTaskKind('floor_report')).toBe(true);
    expect(reporterBriefOutcomes('floor_report')).toEqual([]);
    expect(reporterBriefOutcomes('scheduled_brief')[0]?.id).toBe('scheduled_brief');
  });

  it('the template report has the eight sections the manager expects (spend included)', () => {
    const d: FloorDigest = {
      generatedAt: '2026-11-10T06:00:00.000Z',
      localDate: '2026-11-10',
      since: null,
      phases: [{ ref: 'TOY-P1', name: 'Autosave', status: 'open', projectKey: 'TOY', lateBugs: ['TOY-9'] }],
      signals: [],
      highRiskMerges: [],
      highRiskMergesMore: 0,
      highRiskApprovalOff: [],
      highRiskWithoutApproval: [],
      highRiskWithoutApprovalMore: 0,
      backingOff: [],
      devopsOpen: [],
      resolvedByBa: [],
      failures: [],
      interests: {
        count: 2,
        active: 1,
        runs: 3,
        delivered: 2,
        unrated: 2,
        highlights: [
          {
            interest: 'Rust async',
            items: [{ title: 'Tokio 2.0', kind: 'article', source: 'tokio.rs', url: 'https://tokio.rs/x' }],
            more: 1,
          },
        ],
        failing: [{ interest: 'AI weekly', failCount: 3, error: 'no curator online' }],
      },
      spend: {
        currency: 'USD',
        sinceMicros: 1_500_000,
        monthMicros: 42_000_000,
        overheadMonthMicros: 2_000_000,
        projects: [
          {
            key: 'TOY',
            name: 'Toy',
            monthMicros: 40_000_000,
            budgetMicros: 50_000_000,
            percent: 80,
            state: 'warning',
          },
        ],
      },
    };
    const text = renderFloorReportFallback(d);
    expect(text).toContain('TOY-P1 Autosave: open, held open by late bugs TOY-9');
    expect((text.match(/^## /gm) ?? []).length).toBe(8);
    expect(text).not.toContain('High-risk cards finished');
    const withRisk = renderFloorReportFallback({
      ...d,
      highRiskMerges: [{ ref: 'TOY-4', title: 'Billing', projectKey: 'TOY', analysis: 'touches money' }],
    });
    expect(withRisk).toContain('## High-risk cards finished\n- TOY-4 Billing (TOY): touches money');
    expect(text).toContain('## Spend');
    expect(text).toContain('- TOY Toy: $40.00 of $50.00 (80%)');
    expect(text).toContain('this month $42.00 (org overhead $2.00)');
    expect(text).toContain('## Interests highlights');
    expect(text).toContain(
      'Interests: 1 active of 2, 3 runs since the last report, 2 items delivered, 2 unrated',
    );
    expect(text).toContain('Tokio 2.0 (article, tokio.rs)');
    expect(text).toContain('and 1 more on the desk');
    expect(text).toContain('Interest AI weekly cannot run (3 tries): no curator online');
    expect(text).not.toContain('owner approval for high-risk cards is off');
    expect(text).not.toContain('High-risk changes merged without owner approval');
    const waived = renderFloorReportFallback({
      ...d,
      highRiskApprovalOff: [
        { projectKey: 'TOY', projectName: 'Toy', byName: 'Pat', at: '2026-11-09T10:00:00.000Z' },
      ],
      highRiskWithoutApproval: [
        {
          ref: 'TOY-7',
          title: 'Login rework',
          projectKey: 'TOY',
          categories: ['authentication, permissions or secrets'],
          landed: 'abc1234def',
          at: '2026-11-10T05:00:00.000Z',
        },
      ],
      highRiskWithoutApprovalMore: 1,
    });
    expect(waived).toContain(
      'Warning: owner approval for high-risk cards is off in TOY (turned off by Pat on 2026-11-09).',
    );
    expect(waived).toContain(
      '## High-risk changes merged without owner approval\n- TOY-7 Login rework (TOY): authentication, permissions or secrets; landed as abc1234def at 2026-11-10T05:00:00.000Z\n- and 1 more',
    );
  });

  it('a high-risk merge without owner approval makes a report; the warning alone does not', () => {
    const base = {
      generatedAt: '2026-11-10T06:00:00.000Z',
      localDate: '2026-11-10',
      since: null,
      phases: [],
      signals: [],
      backingOff: [],
      devopsOpen: [],
      resolvedByBa: [],
      failures: [],
      spend: { currency: 'USD', sinceMicros: 0, monthMicros: 0, overheadMonthMicros: 0, projects: [] },
    };
    // a digest stored before the fields existed still parses
    const old = FloorDigestSchema.parse(base);
    expect(old.highRiskApprovalOff).toEqual([]);
    expect(old.highRiskWithoutApproval).toEqual([]);
    expect(old.highRiskWithoutApprovalMore).toBe(0);
    const warningOnly = FloorDigestSchema.parse({
      ...base,
      highRiskApprovalOff: [{ projectKey: 'TOY', projectName: 'Toy', byName: 'Pat', at: null }],
    });
    expect(floorDigestIsEmpty(warningOnly)).toBe(true);
    const merged = FloorDigestSchema.parse({
      ...base,
      highRiskWithoutApproval: [
        {
          ref: 'TOY-7',
          title: 'x',
          projectKey: 'TOY',
          categories: [],
          landed: null,
          at: '2026-11-10T05:00:00.000Z',
        },
      ],
    });
    expect(floorDigestIsEmpty(merged)).toBe(false);
  });
});

describe('A24: holds waiting on a workstation in the daily report', () => {
  const base: FloorDigest = {
    generatedAt: '2026-10-27T12:00:00Z',
    localDate: '2026-10-27',
    since: null,
    phases: [],
    signals: [],
    highRiskMerges: [],
    highRiskMergesMore: 0,
    backingOff: [],
    devopsOpen: [],
    resolvedByBa: [],
    failures: [],
    interests: { count: 0, active: 0, runs: 0, delivered: 0, unrated: 0, highlights: [], failing: [] },
    spend: { currency: 'USD', sinceMicros: 0, monthMicros: 0, overheadMonthMicros: 0, projects: [] },
  } as unknown as FloorDigest;

  it('an older digest without the field still parses, and prints no such section', () => {
    expect(FloorDigestSchema.shape.localHolds.safeParse(undefined).success).toBe(true);
    expect(renderFloorReportFallback(base)).not.toContain('Waiting for approval on a workstation');
  });

  it('lists each hold with workstation, kind, card and age, and makes the day worth a report', () => {
    const d = {
      ...base,
      localHolds: [
        {
          workstation: 'Studio',
          kind: 'devops.task',
          card: 'TOY-4',
          heldAt: '2026-10-27T09:00:00Z',
          ageMinutes: 185,
        },
        {
          workstation: 'Studio',
          kind: 'env.ensure',
          card: null,
          heldAt: '2026-10-27T11:00:00Z',
          ageMinutes: 65,
        },
      ],
    };
    const text = renderFloorReportFallback(d);
    expect(text).toContain('## Waiting for approval on a workstation (over 1 hour)');
    expect(text).toContain('devops.task for TOY-4 on Studio, waiting 3 h 5 min');
    expect(text).toContain('env.ensure for - on Studio, waiting 1 h 5 min');
    expect(floorDigestIsEmpty(d)).toBe(false);
    expect(holdAgeText(45)).toBe('45 min');
    expect(holdAgeText(120)).toBe('2 h');
  });
});

describe('GWP-557: a computer that stays at full capacity in the daily report', () => {
  const base: FloorDigest = {
    generatedAt: '2026-12-23T12:00:00Z',
    localDate: '2026-12-23',
    since: null,
    phases: [],
    signals: [],
    highRiskMerges: [],
    highRiskMergesMore: 0,
    backingOff: [],
    devopsOpen: [],
    resolvedByBa: [],
    failures: [],
    interests: { count: 0, active: 0, runs: 0, delivered: 0, unrated: 0, highlights: [], failing: [] },
    spend: { currency: 'USD', sinceMicros: 0, monthMicros: 0, overheadMonthMicros: 0, projects: [] },
  } as unknown as FloorDigest;

  it('an older digest without the field still parses, and prints no such section', () => {
    expect(FloorDigestSchema.shape.fullCapacity.safeParse(undefined).success).toBe(true);
    expect(renderFloorReportFallback(base)).not.toContain('## Capacity');
  });

  it('prints exactly one line per computer, and never makes a report on its own', () => {
    const d = {
      ...base,
      fullCapacity: [
        { workstation: 'Studio', refusals: 12, hours: 2 },
        { workstation: 'Laptop', refusals: 10, hours: 1 },
      ],
    };
    const text = renderFloorReportFallback(d);
    expect(text).toContain('## Capacity');
    const lines = text.split('\n').filter((l) => l.includes('as busy'));
    expect(lines).toEqual([
      '- Computer Studio refused 12 shifts as busy over the last 2 hours: it is at full capacity.',
      '- Computer Laptop refused 10 shifts as busy over the last 1 hour: it is at full capacity.',
    ]);
    expect(floorDigestIsEmpty(d)).toBe(true);
  });
});
