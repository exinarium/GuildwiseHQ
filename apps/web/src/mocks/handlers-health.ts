import type { HealthComputer, OrgHealthResponse, PreflightCheck } from '@aom/shared';
import { HttpResponse, http } from 'msw';
import { newId } from '../lib/secure.ts';
import { db } from './db.ts';

/**
 * Mock server for Settings "Is everything working?" (VITE_MSW=1 dev): the first computer's last check report. "Check
 * again" answers after about two seconds with a fresh report that matches the request, and tells the open pages
 * (`preflight.changed`), as a runner and the server do. Every third "Check again" is never answered, so the page's
 * time-out ("The computer has not answered yet.") can be seen; after two minutes that request is `timed_out`, as the
 * server says.
 */
const A = '/api';
const ANSWER_MS = 2_000;
/** The server's own time-out of a request (PREFLIGHT_CHECK_TIMEOUT_MS). */
const SERVER_TIMEOUT_MS = 2 * 60_000;
/** Every `NEVER_ANSWER_EVERY`-th "Check again" gets no answer. */
const NEVER_ANSWER_EVERY = 3;
let asked = 0;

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

function checkState(): HealthComputer['check']['state'] {
  if (!state.requestId || state.answersRequestId === state.requestId) return 'idle';
  const age = Date.now() - Date.parse(state.requestedAt ?? '');
  return age >= SERVER_TIMEOUT_MS ? 'timed_out' : 'checking';
}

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
      state: checkState(),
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
    const requestId = newId();
    state.requestedAt = new Date().toISOString();
    state.requestId = requestId;
    asked++;
    if (asked % NEVER_ANSWER_EVERY === 0) {
      db.socket?.handle({ type: 'preflight.changed', workstationId: ws.id });
      return HttpResponse.json({ requested: 1, skipped: 0 }, { status: 202 });
    }
    setTimeout(() => {
      state.checkedAt = new Date().toISOString();
      state.checks = baseChecks(true);
      state.answersRequestId = requestId;
      db.socket?.handle({ type: 'preflight.changed', workstationId: ws.id });
    }, ANSWER_MS);
    return HttpResponse.json({ requested: 1, skipped: 0 }, { status: 202 });
  }),
];
