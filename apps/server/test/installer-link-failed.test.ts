import { describe, expect, it } from 'vitest';
import { codeExpiry, INSTALLER_TTL_MS, installerChecks } from '../src/commands/installer.ts';
import { renderLinkFailed } from '../src/installer/render.ts';

describe('an expired or used install link', () => {
  it('bash: prints the two lines on stderr and stops before changing anything', () => {
    const s = renderLinkFailed('bash', 'https://hq.example');
    expect(s.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(s).toContain("printf '%s\\n' 'This install link has expired or was already used.' >&2");
    expect(s).toContain('https://hq.example/settings/computers > Add a computer');
    expect(s.trim().endsWith('exit 1')).toBe(true);
    expect(s.split('\n').filter(Boolean)).toHaveLength(4);
  });

  it('PowerShell: returns instead of closing the window', () => {
    const s = renderLinkFailed('powershell', 'https://hq.example');
    expect(s).toContain("Write-Host 'This install link has expired or was already used.'");
    expect(s).not.toContain('exit');
    expect(s.trim().endsWith('return')).toBe(true);
  });
});

describe('the code minted at fetch time', () => {
  it('lives at least the installer window from the fetch, never less than the session', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const late = new Date(now.getTime() + 60_000);
    expect(codeExpiry(late, now).getTime()).toBe(now.getTime() + INSTALLER_TTL_MS);
    const far = new Date(now.getTime() + 2 * INSTALLER_TTL_MS);
    expect(codeExpiry(far, now)).toEqual(far);
  });
});

describe('installerChecks', () => {
  it('ignores entries without a valid check and keeps the first-reported order', () => {
    const at = '2026-12-17T10:00:00.000Z';
    expect(
      installerChecks([
        { step: 'Paired', status: 'ok', detail: '', at },
        { step: 'check:git', status: 'info', detail: 'ok', check: { id: 'git', state: 'ok' }, at },
        { step: 'check:x', status: 'info', detail: '', check: { id: 'X!', state: 'ok' }, at },
        { step: 'check:node', status: 'info', detail: 'old', check: { id: 'node', state: 'failed' }, at },
        { step: 'check:git', status: 'info', detail: 'again', check: { id: 'git', state: 'needs_you' }, at },
      ]).map((c) => [c.id, c.state, c.title, c.detail]),
    ).toEqual([
      ['git', 'needs_you', 'git', 'again'],
      ['node', 'failed', 'node', 'old'],
    ]);
  });
});
