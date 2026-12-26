import { describe, expect, it } from 'vitest';
import { redactUrl, requestLogSerializer } from '../src/app.ts';
import {
  APP_CASE_TOKENS,
  U,
  URL_APP_CASES,
  URL_PARITY_CASES,
  URL_PROXY_OVER_CASES,
  URL_READABLE,
} from './fixtures/redact-url-cases.ts';

/** Request-log redaction of URLs, without booting the app (the cases are shared with the Caddyfile filter test). */

describe('redactUrl', () => {
  it('gives the expected log form for every case', () => {
    for (const [input, out] of URL_APP_CASES) {
      expect(out).not.toContain('FAKE');
      expect(redactUrl(input), input).toBe(out);
    }
  });

  it('leaves the raw, once- and twice-encoded token out of every redacted line', () => {
    for (const [input] of URL_APP_CASES) {
      const out = redactUrl(input);
      for (const form of APP_CASE_TOKENS) expect(out, input).not.toContain(form);
    }
  });

  it('gives exactly the shared result for every case it has in common with the proxy', () => {
    for (const [input, out] of URL_PARITY_CASES) {
      expect(out).not.toContain('FAKE');
      expect(redactUrl(input), input).toBe(out);
    }
  });

  it('keeps readable what the proxy over-redacts, and removes every secret there too', () => {
    for (const [input, , app] of URL_PROXY_OVER_CASES) {
      expect(app).not.toContain('FAKE');
      expect(redactUrl(input), input).toBe(app);
    }
  });

  it('logs URLs without a secret unchanged', () => {
    for (const u of URL_READABLE) expect(redactUrl(u), u).toBe(u);
  });
});

describe('requestLogSerializer', () => {
  it('logs the desk undo token as [redacted]', () => {
    const r = requestLogSerializer({ method: 'POST', url: `/api/m/desk/undo/${U}` });
    expect(r.url).toBe('/api/m/desk/undo/[redacted]');
    expect(r.method).toBe('POST');
  });

  it('logs a token behind a percent-encoded key as [redacted]', () => {
    const r = requestLogSerializer({ method: 'GET', url: '/pair?pairing%5Fcode=FAKE&x=1' });
    expect(r.url).toBe('/pair?pairing%5Fcode=[redacted]&x=1');
  });
});
