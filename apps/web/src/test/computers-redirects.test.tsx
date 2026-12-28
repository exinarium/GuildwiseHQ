import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, Navigate, RouterProvider, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { computersRedirect } from '../lib/computers.ts';

/** Old addresses of the Computers page (`/workstations…`) land on Settings > Computers. */
const ID = '00000000-0000-4000-8000-000000000001';

function Old() {
  const { pathname, search, hash } = useLocation();
  return <Navigate to={computersRedirect(pathname, search, hash)} replace />;
}
function Where() {
  const l = useLocation();
  return <p data-testid="where">{`${l.pathname}${l.search}${l.hash}`}</p>;
}
function land(at: string) {
  const router = createMemoryRouter(
    [
      { path: '/workstations', element: <Old /> },
      { path: '/workstations/*', element: <Old /> },
      { path: '*', element: <Where /> },
    ],
    { initialEntries: [at] },
  );
  render(<RouterProvider router={router} />);
  return screen.findByTestId('where');
}

describe('old /workstations addresses', () => {
  it.each([
    ['/workstations', '/settings/computers'],
    ['/workstations?add=1', '/settings/computers?add=1'],
    [`/workstations?open=${ID}`, `/settings/computers?open=${ID}#computer-${ID}`],
    [`/workstations?devopsRequest=${ID}`, `/settings/computers?devopsRequest=${ID}`],
    [`/workstations#computer-${ID}`, `/settings/computers#computer-${ID}`],
    [`/workstations/${ID}/approvals`, `/settings/computers/${ID}/approvals`],
    [`/workstations/${ID}/devops-log`, `/settings/computers/${ID}/devops-log`],
    [`/workstations/${ID}/integrations?tab=ai`, `/settings/computers/${ID}/integrations?tab=ai`],
    [`/workstations/${ID}`, `/settings/computers?open=${ID}#computer-${ID}`],
    [`/workstations/${ID}/unknown`, `/settings/computers?open=${ID}#computer-${ID}`],
  ])('%s lands on %s', async (from, to) => {
    expect(await land(from)).toHaveTextContent(to);
  });

  it('the router sends every old path to the redirect', () => {
    const router = readFileSync(join(__dirname, '../router.tsx'), 'utf8');
    expect(router).toContain("{ path: '/workstations', element: <ToComputers /> }");
    expect(router).toContain("{ path: '/workstations/*', element: <ToComputers /> }");
    expect(router).not.toMatch(/path: '\/workstations[^']*', element: <(?!ToComputers)/);
  });
});

/** No page link to the old address is left (API paths `/api/workstations…` and client calls stay). */
describe('no link to /workstations', () => {
  const ROOT = join(__dirname, '../../../..');
  const DIRS = ['apps/web/src', 'apps/server/src', 'apps/desktop/src', 'packages/shared/src'];
  const SKIP =
    /(\/test\/|\.test\.|\/mocks\/|apps\/web\/src\/api\/|apps\/web\/src\/router\.tsx$|apps\/web\/src\/lib\/computers\.ts$|apps\/web\/src\/help\/pageHelp\.ts$)/;
  // A path after a quote, bracket, space or `=`, or after a server address variable (`$ServerUrl/…`, `${SERVER_URL}/…`).
  const LINK = /(?<=['"`(}\s=]|Url|URL)\/workstations(?![\w.-])/;
  const API = /(\b(get|post|put|del|patch)\b[^\n]*\(\s*[`'"]|\/api\/[\w/:-]*)$/;
  function* files(dir: string): Generator<string> {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) yield* files(p);
      else if (/\.(ts|tsx|md|sh|ps1|cjs)$/.test(name)) yield p;
    }
  }

  it('recognises page links in code, markdown and installer text, and leaves API calls alone', () => {
    const isLink = (line: string) => {
      const m = LINK.exec(line);
      return !!m && !API.test(line.slice(0, m.index));
    };
    expect(isLink('to={`/workstations?open=${id}`}')).toBe(true);
    expect(isLink('on the [Workstations](/workstations) page')).toBe(true);
    expect(isLink('Write-Host "  Open $ServerUrl/workstations to see this PC"')).toBe(true);
    expect(isLink('say "Next: open ${SERVER_URL}/workstations"')).toBe(true);
    expect(isLink('api.get(`/workstations/${id}/providers`)')).toBe(false);
    expect(isLink("fetch('/api/workstations')")).toBe(false);
    expect(isLink('see [Workstations](/help/workstations-and-installer)')).toBe(false);
  });

  it('in the app, the Desk, help, e-mails, the setup page, the installer and the desktop app', () => {
    const found: string[] = [];
    for (const d of DIRS) {
      for (const f of files(join(ROOT, d))) {
        const rel = relative(ROOT, f);
        if (SKIP.test(rel)) continue;
        readFileSync(f, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            const m = LINK.exec(line);
            if (m && !API.test(line.slice(0, m.index))) found.push(`${rel}:${i + 1}: ${line.trim()}`);
          });
      }
    }
    expect(found).toEqual([]);
  });
});

/** docs/RUNNER.md names the Windows scheduled task by its real name. */
describe('RUNNER.md', () => {
  const doc = readFileSync(join(__dirname, '../../../../docs/RUNNER.md'), 'utf8');

  it('calls the Windows task "Guildwise HQ runner" everywhere', () => {
    const names = [...doc.matchAll(/-TaskName "([^"]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names)).toEqual(new Set(['Guildwise HQ runner']));
    expect(doc).toContain('**"Guildwise HQ runner"** scheduled task');
    expect(doc).not.toMatch(/"Guildwise runner"/);
  });

  it('says to retire the computer on Settings > Computers', () => {
    expect(doc).toContain('**Retire** on Settings > Computers');
    expect(doc).not.toContain('Retire on the Workstations page');
  });
});
