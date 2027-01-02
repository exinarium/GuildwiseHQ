import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAppDownload, navigate, withPick } from '../components/workstations/DesktopAppDownload.tsx';

/** The signed desktop release on the Add workstation page: honest sub-line, Linux package choice, SHA-256. */
const TOKEN = `gwpl_${'Qx7_-'.repeat(9)}`;
const SHA = 'ab'.repeat(32);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let release: Record<string, unknown>;
const asked: string[] = [];
const visited: string[] = [];

beforeEach(() => {
  asked.length = 0;
  visited.length = 0;
  release = {
    available: true,
    version: '2.0.0',
    size: 90_000_000,
    verified: true,
    sha256: SHA,
    fileName: 'guildwise_2.0.0_amd64.deb',
    choices: [
      { arch: 'x64', kind: 'deb', size: 90_000_000 },
      { arch: 'arm64', kind: 'deb', size: 90_000_000 },
      { arch: 'x64', kind: 'rpm', size: 90_000_000 },
    ],
  };
  vi.spyOn(navigate, 'to').mockImplementation((u: string) => {
    visited.push(u);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.startsWith('/api/desktop/release/')) {
        asked.push(url);
        return json(release);
      }
      if ((init.method ?? 'GET') === 'POST')
        return json(
          {
            id: '0192f3a0-0000-7000-8000-000000000902',
            os: 'linux',
            expiresAt: '2026-12-17T09:30:00.000Z',
            downloadUrl: `https://hq.test/desktop/download/linux?token=${TOKEN}`,
            openUrl: `guildwise://connect?server=https%3A%2F%2Fhq.test&token=${TOKEN}`,
            release: { version: '2.0.0', size: 90_000_000 },
            code: { code: 'ABCD-EFGH', expiresAt: '2026-12-17T09:30:00.000Z' },
          },
          201,
        );
      return json({ id: 'x', state: 'waiting', steps: [], doctor: [] });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wrap = (os: 'linux' | 'windows' = 'linux') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DesktopAppDownload os={os} onOsChange={() => {}} />
    </QueryClientProvider>,
  );

describe('the signed desktop release on the page', () => {
  it('says signed by Guildwise and shows the SHA-256 for a verified release', async () => {
    release = { ...release, signed: true, fileName: 'Guildwise-Setup-2.0.0-x64.exe' };
    wrap('windows');
    expect(
      await screen.findByText('We think this computer runs Windows. 90 MB, signed by Guildwise.'),
    ).toBeTruthy();
    expect(screen.getByTestId('desktop-sha256').textContent).toContain(`SHA-256: ${SHA.slice(0, 16)}…`);
    // a Windows file signed by a publisher needs no warning and no steps
    expect(screen.queryByTestId('desktop-windows-unsigned')).toBeNull();
    expect(screen.queryByText(/unknown publisher|More info|Run anyway/)).toBeNull();
  });

  it('says it is an unsigned test build, without a checksum, for an unverified release', async () => {
    release = { ...release, verified: false, sha256: null };
    wrap('windows');
    expect(
      await screen.findByText('We think this computer runs Windows. 90 MB, a test build that is not signed.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('desktop-sha256')).toBeNull();
  });

  it('tells, before the download, what Windows shows for a file not signed by a publisher and how to check it', async () => {
    release = { ...release, signed: false, fileName: 'Guildwise-Setup-2.0.0-x64.exe' };
    const { container } = wrap('windows');
    const help = await screen.findByTestId('desktop-windows-unsigned');
    expect(
      screen.getByText(
        'We think this computer runs Windows. 90 MB, checked by Guildwise but not signed by a publisher.',
      ),
    ).toBeTruthy();
    const text = help.textContent ?? '';
    expect(text).toContain('unknown publisher');
    expect(text).toContain('1. Click More info.');
    expect(text).toContain('then click Run anyway.');
    expect(text).toContain('matches the SHA-256 shown on this page');
    expect(screen.getByTestId('desktop-windows-check').textContent).toBe(
      `(Get-FileHash "$HOME\\Downloads\\Guildwise-Setup-2.0.0-x64.exe").Hash -eq '${SHA}'`,
    );
    // the checksum the steps refer to is part of the help
    expect(help.contains(screen.getByTestId('desktop-sha256'))).toBe(true);
    // all of it comes before the download button
    const button = screen.getByRole('button', { name: 'Download and open' });
    expect(help.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.textContent).not.toMatch(/SmartScreen|turn off|disable|switch off/i);
  });

  it('counts a Windows file without a signing record as not signed', async () => {
    release = { ...release, fileName: 'Guildwise-Setup-2.0.0-x64.exe' };
    delete release.signed;
    wrap('windows');
    expect(await screen.findByTestId('desktop-windows-unsigned')).toBeTruthy();
  });

  it('decides from the server, not from the file name', async () => {
    release = { ...release, signed: false, fileName: 'guildwise_2.0.0_amd64.deb' };
    wrap('windows');
    expect(await screen.findByTestId('desktop-windows-unsigned')).toBeTruthy();
  });

  it('shows the steps without a check line for an unverified test build', async () => {
    release = { ...release, verified: false, sha256: null, fileName: 'Guildwise-Setup-0.2.0-x64.exe' };
    const { container } = wrap('windows');
    const help = await screen.findByTestId('desktop-windows-unsigned');
    expect(help.textContent).toContain('Run anyway');
    expect(screen.queryByTestId('desktop-windows-check')).toBeNull();
    expect(container.textContent).not.toMatch(/SmartScreen|turn off|disable|switch off/i);
  });

  it('builds no check line from a file name or checksum of an unexpected shape', async () => {
    release = { ...release, signed: false, fileName: 'x"; Remove-Item *; "', sha256: SHA };
    wrap('windows');
    await screen.findByTestId('desktop-windows-unsigned');
    expect(screen.queryByTestId('desktop-windows-check')).toBeNull();
  });

  it('shows no Windows steps on Linux, whose packages carry no publisher signature', async () => {
    release = { ...release, signed: false };
    wrap('linux');
    expect(
      await screen.findByText('We think this computer runs Linux. 90 MB, signed by Guildwise.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('desktop-windows-unsigned')).toBeNull();
  });

  it('lets Linux choose .rpm and Arm, and downloads that package through the link', async () => {
    const { container } = wrap('linux');
    await screen.findByTestId('desktop-linux-choice');
    await userEvent.click(screen.getByLabelText('.rpm (Fedora)'));
    await userEvent.click(screen.getByLabelText('Arm'));
    await waitFor(() => expect(asked.at(-1)).toBe('/api/desktop/release/linux?arch=arm64&pkg=rpm'));
    await userEvent.click(screen.getByRole('button', { name: 'Download and open' }));
    await waitFor(() =>
      expect(visited).toEqual([`https://hq.test/desktop/download/linux?token=${TOKEN}&arch=arm64&pkg=rpm`]),
    );
    expect(container.innerHTML).not.toContain('gwpl_');
  });

  it('adds the pick to the download address only when there is one', () => {
    expect(withPick('https://x/d?token=t', {})).toBe('https://x/d?token=t');
    expect(withPick('https://x/d?token=t', { pkg: 'rpm' })).toBe('https://x/d?token=t&pkg=rpm');
    expect(withPick('https://x/d', { arch: 'arm64' })).toBe('https://x/d?arch=arm64');
  });
});
