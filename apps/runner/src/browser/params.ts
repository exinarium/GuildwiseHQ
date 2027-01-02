import { BROWSER_OPS, type BrowserOp } from './rpc.ts';

/**
 * The checks the runner's browser front ends make before the `browser` rpc: `aom browser <argv>` and the typed tool
 * (`aom browser-mcp`, docs/RUNNER.md "Runner browser tool"). Both call `browserCallParams`, so both refuse the same input
 * with the same text; everything else (lengths, scope, refusals of the page) is the rpc's (browser/rpc.ts).
 */
export const BROWSER_USAGE =
  'usage: aom browser open <url> | snapshot [--text] | click <selector> | fill <selector> <value> | type <selector> <text> | press <key> | wait <selector> | wait --text "<text>" [--timeout <s>] | screenshot [--name <name>] [--full-page] [--no-attach] | console [--all] | status | close';

/** Seconds: a longer timeout is cut to this, not refused. */
export const BROWSER_MAX_TIMEOUT_S = 60;

export type BrowserCallParams = { ok: true; params: Record<string, unknown> } | { ok: false; error: string };

const isOp = (v: unknown): v is BrowserOp =>
  typeof v === 'string' && (BROWSER_OPS as readonly string[]).includes(v);
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Raw params (from argv or from the typed tool's arguments) to the params of the `browser` rpc: only the fields the op
 * uses, a wrong type counts as missing, a timeout above 60 s is cut to 60. Refuses an unknown op, a missing argument and
 * a timeout that is not a number above 0 with `BROWSER_USAGE`.
 */
export function browserCallParams(raw: Record<string, unknown>): BrowserCallParams {
  const usage: BrowserCallParams = { ok: false, error: BROWSER_USAGE };
  const op = raw.op;
  if (!isOp(op)) return usage;
  const params: Record<string, unknown> = { op };
  if (raw.timeout !== undefined) {
    const n =
      typeof raw.timeout === 'number' || typeof raw.timeout === 'string' ? Number(raw.timeout) : Number.NaN;
    if (!Number.isFinite(n) || n <= 0) return usage;
    params.timeout = Math.min(n, BROWSER_MAX_TIMEOUT_S);
  }
  switch (op) {
    case 'open': {
      const url = nonEmpty(raw.url);
      if (!url) return usage;
      params.url = url;
      break;
    }
    case 'snapshot':
      if (raw.asText === true) params.asText = true;
      break;
    case 'click': {
      const selector = nonEmpty(raw.selector);
      if (!selector) return usage;
      params.selector = selector;
      break;
    }
    case 'fill': {
      const selector = nonEmpty(raw.selector);
      const value = str(raw.value);
      if (!selector || value === undefined) return usage;
      params.selector = selector;
      params.value = value;
      break;
    }
    case 'type': {
      const selector = nonEmpty(raw.selector);
      const text = str(raw.text);
      if (!selector || text === undefined) return usage;
      params.selector = selector;
      params.text = text;
      break;
    }
    case 'press': {
      const key = nonEmpty(raw.key);
      if (!key) return usage;
      params.key = key;
      break;
    }
    case 'wait': {
      const text = str(raw.text);
      const selector = nonEmpty(raw.selector);
      if (text !== undefined) params.text = text;
      else if (selector) params.selector = selector;
      else return usage;
      break;
    }
    case 'screenshot': {
      const name = nonEmpty(raw.name);
      if (name) params.name = name;
      if (raw.fullPage === true) params.fullPage = true;
      if (raw.attach === false) params.attach = false;
      break;
    }
    case 'console':
      if (raw.all === true) params.all = true;
      break;
    case 'status':
    case 'close':
      break;
  }
  return { ok: true, params };
}
