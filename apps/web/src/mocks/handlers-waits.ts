import type { ForgeRepoList, GitHubAccessStatusDto } from '@aom/shared';
import { HttpResponse, http } from 'msw';
import { newId } from '../lib/secure.ts';
import { db } from './db.ts';

/**
 * Mock server for the screens that wait for a computer (VITE_MSW=1 dev), so the "Checking" indicator, the time-out and
 * "Try again" can be seen. "Check again", the SSH actions and a GitHub access change answer after a few seconds with a
 * new git report stamp, as a runner does. A workstation named "Slow box" never answers. A GitHub access change whose
 * default owner is "nobody" is refused (an account the sign-in cannot see). The repository list answers after a
 * moment; the search "slow" answers after five seconds and the search "never" stays pending.
 */
const A = '/api';
const ANSWER_MS = 3_000;
const SLOW_MS = 5_000;
const SLOW_BOX = 'Slow box';

/** The runner's forced git report after the action: a new `git.checkedAt` (the server receive time). */
function reportGitLater(id: string) {
  const w = db.workstations.find((x) => x.id === id);
  if (!w || w.name === SLOW_BOX) return;
  setTimeout(() => {
    w.git = { connections: w.git?.connections ?? [], checkedAt: new Date().toISOString() };
  }, ANSWER_MS);
}

type RepoAsk = { provider: string; search?: string; askedAt: number };
const repoAsks = new Map<string, RepoAsk>();
const accessAsks = new Map<string, { at: number; status: GitHubAccessStatusDto | null }>();

function repoList(requestId: string, a: RepoAsk): ForgeRepoList {
  const age = Date.now() - a.askedAt;
  const ready = a.search === 'never' ? false : age >= (a.search === 'slow' ? SLOW_MS : 1_000);
  return {
    requestId,
    provider: a.provider,
    state: ready ? 'done' : 'pending',
    repos: ready
      ? [
          {
            provider: a.provider,
            fullName: 'acme/barcode-camera',
            cloneUrl: 'https://github.com/acme/barcode-camera.git',
            private: true,
            defaultBranch: 'main',
          },
        ]
      : [],
    error: null,
  } as ForgeRepoList;
}

export const waitHandlers = [
  http.post(`${A}/workstations/:id/git/recheck`, ({ params }) => {
    reportGitLater(String(params.id));
    return HttpResponse.json({ ok: true }, { status: 202 });
  }),
  http.post(`${A}/workstations/:id/git/ssh`, ({ params }) => {
    reportGitLater(String(params.id));
    return HttpResponse.json({ ok: true }, { status: 202 });
  }),
  http.post(`${A}/workstations/:id/github-access`, async ({ params, request }) => {
    const b = (await request.json()) as { defaultOwner?: string };
    const commandId = newId();
    const slow = db.workstations.find((x) => x.id === String(params.id))?.name === SLOW_BOX;
    const refused = b.defaultOwner === 'nobody';
    accessAsks.set(commandId, {
      at: Date.now(),
      status: slow
        ? null
        : refused
          ? { state: 'refused', reason: 'unknown_owner' }
          : { state: 'done', reason: null },
    });
    if (!refused) reportGitLater(String(params.id));
    return HttpResponse.json({ ok: true, commandId }, { status: 202 });
  }),
  http.get(`${A}/workstations/:id/github-access/:commandId`, ({ params }) => {
    const a = accessAsks.get(String(params.commandId));
    if (!a) return HttpResponse.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
    const answered = a.status && Date.now() - a.at >= ANSWER_MS;
    return HttpResponse.json(answered ? a.status : { state: 'pending', reason: null });
  }),
  http.post(`${A}/workstations/:id/git/repos`, async ({ request }) => {
    const b = (await request.json()) as { provider: string; search?: string };
    const requestId = newId();
    const a: RepoAsk = { provider: b.provider, askedAt: Date.now() };
    if (b.search !== undefined) a.search = b.search;
    repoAsks.set(requestId, a);
    return HttpResponse.json(repoList(requestId, a), { status: 202 });
  }),
  http.get(`${A}/workstations/:id/git/repos/:requestId`, ({ params }) => {
    const id = String(params.requestId);
    const a = repoAsks.get(id);
    if (!a) return HttpResponse.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
    return HttpResponse.json(repoList(id, a));
  }),
];
