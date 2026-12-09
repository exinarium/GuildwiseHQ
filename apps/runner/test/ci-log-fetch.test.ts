import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CI_LOG_FETCH_MAX_BYTES } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { dropFirstLine, fetchCiLog } from '../src/ci/log-fetch.ts';
import { ciLogTail } from '../src/ci/run-jobs.ts';
import { registerSecret, unregisterSecret } from '../src/secrets/redact.ts';

const RUN = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';
const REQ = '11111111-1111-4111-8111-111111111111';

function setup(files: Record<string, string> = {}, runId = RUN) {
  const logsDir = mkdtempSync(join(tmpdir(), 'ci-log-fetch-'));
  const dir = join(logsDir, 'ci', runId);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return { logsDir, dir };
}

const secrets: string[] = [];
afterEach(() => {
  for (const s of secrets.splice(0)) unregisterSecret(s);
});

describe('fetchCiLog', () => {
  it('returns the log of the job, found from the run id and the job index', async () => {
    const { logsDir } = setup({ '0-build.log': 'one\n', '1-test.log': '## step 1 "Test"\nok\n' });
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 1 });
    expect(r).toEqual({
      requestId: REQ,
      ok: true,
      text: '## step 1 "Test"\nok\n',
      totalBytes: 20,
      truncated: false,
    });
  });

  it('redacts registered secrets and secret shapes, and strips ANSI codes', async () => {
    const secret = 'pw-very-secret-value-123';
    registerSecret(secret);
    secrets.push(secret);
    const token = `ghp_${'A'.repeat(36)}`;
    const { logsDir } = setup({ '0-test.log': `\u001b[31mred\u001b[0m ${secret} ${token}\n` });
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 0 });
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain(secret);
    expect(r.text).not.toContain(token);
    expect(r.text).not.toContain('\u001b');
    expect(r.text).toMatch(/^red /);
  });

  it('keeps the end of a log over the cap, starting on a line boundary', async () => {
    const line = `${'x'.repeat(99)}\n`;
    const body = line.repeat(Math.ceil((CI_LOG_FETCH_MAX_BYTES * 1.5) / line.length));
    const text = `${body}## exit 1\n`;
    const { logsDir } = setup({ '0-test.log': text });
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 0 });
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.totalBytes).toBe(Buffer.byteLength(text));
    expect(Buffer.byteLength(r.text ?? '')).toBeLessThanOrEqual(CI_LOG_FETCH_MAX_BYTES);
    expect(r.text?.endsWith('## exit 1\n')).toBe(true);
    expect(r.text?.startsWith(line)).toBe(true);
  });

  it('cuts to the cap when the read window is under it but the text is over (no margin case)', async () => {
    const line = `${'y'.repeat(99)}\n`;
    const text = line.repeat(Math.ceil((CI_LOG_FETCH_MAX_BYTES + 1000) / line.length));
    const { logsDir } = setup({ '0-test.log': text });
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 0 });
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text ?? '')).toBeLessThanOrEqual(CI_LOG_FETCH_MAX_BYTES);
    expect(r.text?.startsWith(line)).toBe(true);
  });

  it('answers not_found for an unknown run', async () => {
    const { logsDir } = setup({ '0-test.log': 'x\n' });
    const r = await fetchCiLog(
      { logsDir },
      { requestId: REQ, runId: '22222222-2222-4222-8222-222222222222', job: 0 },
    );
    expect(r).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('refuses a run id that is not a uuid and never reads outside the logs folder', async () => {
    const { logsDir } = setup({ '0-test.log': 'x\n' });
    writeFileSync(join(logsDir, '0-secret.log'), 'outside\n');
    for (const runId of ['..', '../..', `${RUN}/..`, '/etc']) {
      const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId, job: 0 });
      expect(r).toMatchObject({ ok: false, error: 'not_found' });
      expect(r.text).toBeUndefined();
    }
  });

  it('refuses a job index out of range', async () => {
    const { logsDir } = setup({ '0-test.log': 'x\n' });
    for (const job of [-1, 20, 1.5, Number.NaN]) {
      const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job });
      expect(r).toMatchObject({ ok: false, error: 'not_found' });
    }
  });

  it('ignores a path on the message and reads only the run log', async () => {
    const { logsDir } = setup({ '0-test.log': 'own log\n' });
    const msg = { requestId: REQ, runId: RUN, job: 0, path: '/etc/passwd' };
    const r = await fetchCiLog({ logsDir }, msg);
    expect(r.text).toBe('own log\n');
  });

  it('does not follow a symlink named like a job log', async () => {
    const { logsDir, dir } = setup();
    const outside = join(logsDir, 'outside.txt');
    writeFileSync(outside, 'outside\n');
    symlinkSync(outside, join(dir, '0-test.log'));
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 0 });
    expect(r).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('answers not_found when the job file is gone, and does not match another job by prefix', async () => {
    const { logsDir } = setup({ '10-test.log': 'ten\n', '1-x.txt': 'no\n' });
    const r = await fetchCiLog({ logsDir }, { requestId: REQ, runId: RUN, job: 1 });
    expect(r).toMatchObject({ ok: false, error: 'not_found' });
  });
});

describe('dropFirstLine', () => {
  it('drops through the first newline, or only leading replacement characters', () => {
    expect(dropFirstLine('part\nwhole\n')).toBe('whole\n');
    expect(dropFirstLine('��abc')).toBe('abc');
  });
});

describe('ciLogTail', () => {
  it('keeps masking the tail the same way', () => {
    expect(ciLogTail('\u001b[32mok\u001b[0m\n\nlast  \n')).toEqual(['ok', 'last']);
  });
});
