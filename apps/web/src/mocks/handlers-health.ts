import type { HealthComputer, OrgHealthResponse, PreflightCheck } from '@aom/shared';
import { HttpResponse, http } from 'msw';
import { db } from './db.ts';

/**
 * Mock server for Settings "Is everything working?" (VITE_MSW=1 dev): the first computer's last check report. "Check
 * again" answers after about two seconds with a fresh report that matches the request, and tells the open pages
 * (`preflight.changed`), as a runner and the server do.
 */
const A = '/api';
const ANSWER_MS = 2_000;

const baseChecks = (signedIn: boolean): PreflightCheck[] => [
  { id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' },
  {
    id: 'git-host-sign-in',
    title: 'Code hosting',
    detail: 'Signed in to github.com.',
    state: 'ok',
  },
  signedIn
    ? { id: 'ai-runtime-sign-in', title: 'AI sign-in', detail: 'Signed in.', state: 'ok' }
    : {
        id: 'ai-runtime-sign-in',
        title: 'AI sign-in',
        detail: 'Not signed in.',
        state: 'needs_you',
        fixId: 'sign-in-ai',
      },
];

const state = {
  checkedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  checks: baseChecks(false),
  requestedAt: null as string | null,
  requestId: null as string | null,
  answersRequestId: null as string | null,
};

function computer(): HealthComputer | null {
  const ws = db.workstations[0];
  if (!ws) return null;
  return {
    id: ws.id,
    name: ws.name,
    platform: ws.platform ?? null,
    mine: true,
    canManage: true,
    ownerName: 'You',
    cloudKind: null,
    connected: ws.connected,
    lastSeenAt: ws.lastSeenAt ?? null,
    runnerVersion: ws.runnerVersion ?? null,
    preflight: {
      checkedAt: state.checkedAt,
      checks: state.checks,
      answersRequestId: state.answersRequestId,
    },
    preflightSupport: 'yes',
    check: {
      state: state.requestId && state.answersRequestId !== state.requestId ? 'checking' : 'idle',
      requestedAt: state.requestedAt,
      requestId: state.requestId,
    },
    checksExpectedAt: null,
    agentsWorking: 0,
    agentCount: 0,
    waiting: null,
  };
}

export const healthHandlers = [
  http.get(`${A}/org/health`, () => {
    const c = computer();
    const body: OrgHealthResponse = { computers: c ? [c] : [], devices: { phones: 0, watches: 0 } };
    return HttpResponse.json(body);
  }),
  http.post(`${A}/org/health/check`, () => {
    const ws = db.workstations[0];
    if (!ws) return HttpResponse.json({ requested: 0, skipped: 0 }, { status: 202 });
    const requestId = crypto.randomUUID();
    state.requestedAt = new Date().toISOString();
    state.requestId = requestId;
    setTimeout(() => {
      state.checkedAt = new Date().toISOString();
      state.checks = baseChecks(true);
      state.answersRequestId = requestId;
      db.socket?.handle({ type: 'preflight.changed', workstationId: ws.id });
    }, ANSWER_MS);
    return HttpResponse.json({ requested: 1, skipped: 0 }, { status: 202 });
  }),
];
