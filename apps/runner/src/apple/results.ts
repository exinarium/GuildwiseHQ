/**
 * APP-21: the result folder (design section 10). Nothing the broker writes is trusted: only regular files with the fixed
 * names are taken, each within its size cap; pictures must be real PNGs; nothing is ever created from a link entry and
 * every file is written with O_EXCL | O_NOFOLLOW into a folder made just now.
 */

import { closeSync, constants, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { RESULT_FILES, SHOT_NAME_RE } from './names.ts';
import { checkPng } from './png.ts';
import { readTar } from './tar-read.ts';

export const RESULT_CAPS = {
  jsonBytes: 256 * 1024,
  fullLogBytes: 20 * 1024 * 1024,
  shotBytes: 8 * 1024 * 1024,
  shots: 50,
  shotsTotalBytes: 100 * 1024 * 1024,
  streamBytes: 150 * 1024 * 1024,
  entries: 60,
  shortLogBytes: 200 * 1024,
  lineBytes: 2048,
};
export const STEP_NAMES = [
  'source',
  'simulators',
  'build-for-testing',
  'helper',
  'test-without-building',
  'results',
];
export const RESULT_NOTE =
  'The counts and pictures were written by the build itself: a pass shows no mistake was found, not that the code is safe.';

export interface Counts {
  passed: number;
  failed: number;
  skipped: number;
}
export interface Parsed {
  counts: Counts | null;
  failures: { test: string; message: string }[];
  steps: { name: string; scheme?: string; ok: boolean; seconds: number }[];
  fullLog: Buffer;
  shots: { name: string; data: Buffer; width: number; height: number }[];
  refused: { entry: string; why: string }[];
  streamError: string | null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function clean(s: unknown, max: number): string {
  return String(s ?? '')
    .replace(CONTROL_RE, '')
    .slice(0, max);
}

function safeJson(b: Buffer): unknown {
  try {
    return JSON.parse(b.toString('utf8'));
  } catch {
    return undefined;
  }
}

function isCount(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 1_000_000;
}

/** Reads the broker's result stream and keeps only what passes every check. */
export function parseResultStream(stream: Buffer): Parsed {
  const out: Parsed = {
    counts: null,
    failures: [],
    steps: [],
    fullLog: Buffer.alloc(0),
    shots: [],
    refused: [],
    streamError: null,
  };
  const maxFor = (name: string) =>
    name === 'full.log'
      ? RESULT_CAPS.streamBytes
      : name.startsWith('shots/')
        ? RESULT_CAPS.shotBytes
        : RESULT_CAPS.jsonBytes;
  const r = readTar(stream, {
    maxEntryBytes: maxFor,
    maxTotalBytes: RESULT_CAPS.streamBytes,
    maxEntries: RESULT_CAPS.entries,
  });
  out.streamError = r.error;
  const seen = new Set<string>();
  let shotBytes = 0;
  for (const e of r.entries) {
    const refuse = (why: string) => out.refused.push({ entry: clean(e.name, 200), why });
    if (e.type !== '0') {
      refuse(e.type === '2' || e.type === '1' ? 'a link, not followed' : 'not a plain file');
      continue;
    }
    const n = e.name;
    const shot = /^shots\/([^/]+)$/.exec(n);
    const known =
      (RESULT_FILES as readonly string[]).includes(n) ||
      (shot && SHOT_NAME_RE.test(shot[1] as string) && n.endsWith('.png'));
    if (!known || n.includes('..') || n.startsWith('/') || n.includes('\\') || CONTROL_RE.test(n)) {
      CONTROL_RE.lastIndex = 0;
      refuse('not a result file');
      continue;
    }
    if (seen.has(n)) {
      refuse('a second entry with the same name');
      continue;
    }
    seen.add(n);
    if (!e.data) {
      refuse('larger than allowed');
      continue;
    }
    if (n === 'counts.json') {
      const c = safeJson(e.data) as Record<string, unknown> | undefined;
      if (
        c &&
        Object.keys(c).sort().join(',') === 'failed,passed,skipped' &&
        isCount(c.passed) &&
        isCount(c.failed) &&
        isCount(c.skipped)
      )
        out.counts = { passed: c.passed, failed: c.failed, skipped: c.skipped };
      else refuse('not valid counts');
    } else if (n === 'failures.json') {
      const f = safeJson(e.data);
      if (Array.isArray(f))
        out.failures = f
          .slice(0, 20)
          .map((x) => ({ test: clean(x?.test, 500), message: clean(x?.message, 500) }));
      else refuse('not a valid list of failures');
    } else if (n === 'steps.json') {
      const s = safeJson(e.data);
      if (Array.isArray(s))
        out.steps = s
          .slice(0, 20)
          .filter((x) => x && STEP_NAMES.includes(x.name))
          .map((x) => ({
            name: x.name as string,
            ...(typeof x.scheme === 'string' ? { scheme: clean(x.scheme, 64) } : {}),
            ok: x.ok === true,
            seconds: isCount(x.seconds) ? x.seconds : 0,
          }));
      else refuse('not a valid list of steps');
    } else if (n === 'full.log') {
      out.fullLog = e.data.subarray(0, RESULT_CAPS.fullLogBytes);
    } else {
      const png = checkPng(e.data);
      if (!png.ok) refuse('not a real picture');
      else if (out.shots.length >= RESULT_CAPS.shots) refuse('too many pictures');
      else if (shotBytes + e.data.length > RESULT_CAPS.shotsTotalBytes)
        refuse('the pictures are larger than allowed together');
      else {
        shotBytes += e.data.length;
        out.shots.push({
          name: (shot as RegExpExecArray)[1] as string,
          data: e.data,
          width: png.width,
          height: png.height,
        });
      }
    }
  }
  return out;
}

const ERROR_RE = /error:|\*\* BUILD FAILED \*\*|\*\* TEST FAILED \*\*|failed \(|XCTAssert|Fatal/;
const WARNING_RE = /warning:/;

/** The short log: error lines first, then warnings, then the tail, at most 200 KB; long lines cut. */
export function shortLog(full: Buffer, max = RESULT_CAPS.shortLogBytes): string {
  const lines = full
    .toString('utf8')
    .split('\n')
    .map((l) =>
      Buffer.byteLength(l) > RESULT_CAPS.lineBytes ? `${l.slice(0, RESULT_CAPS.lineBytes)} [cut]` : l,
    );
  const errors = lines.filter((l) => ERROR_RE.test(l));
  const warnings = lines.filter((l) => !ERROR_RE.test(l) && WARNING_RE.test(l));
  let out = '';
  const add = (title: string, list: string[], fromEnd = false) => {
    if (!list.length) return;
    const head = `== ${title} ==\n`;
    if (Buffer.byteLength(out + head) > max) return;
    out += head;
    const items = fromEnd ? list.slice(-2000) : list;
    for (const l of items) {
      if (Buffer.byteLength(out) + Buffer.byteLength(l) + 1 > max) return;
      out += `${l}\n`;
    }
  };
  add('errors', errors);
  add('warnings', warnings);
  add('last lines', lines.slice(-400), true);
  return out;
}

/** Writes a file that must not exist yet, never through a link, mode 0600. */
export function writeNew(abs: string, data: Buffer | string): void {
  const fd = openSync(
    abs,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
  } finally {
    closeSync(fd);
  }
}

export interface ResultJson {
  v: 1;
  run: string;
  kind: string;
  commit: string;
  state: string;
  reason: string | null;
  counts: Counts | null;
  failures: Parsed['failures'];
  steps: Parsed['steps'];
  startedAt: string;
  endedAt: string;
  seconds: number;
  sourceBytes: number;
  leftOut: string[];
  shots: { file: string; width: number; height: number; bytes: number }[];
  refused: Parsed['refused'];
  reset: 'done' | 'failed';
  note: string;
}

/** Makes the result folder (it must not exist) with result.json, log.txt and the checked pictures. */
export function writeResultFolder(
  dir: string,
  parsed: Parsed,
  base: Omit<ResultJson, 'v' | 'counts' | 'failures' | 'steps' | 'shots' | 'refused' | 'note'>,
): ResultJson {
  mkdirSync(dir, { mode: 0o700 });
  const shots: ResultJson['shots'] = [];
  if (parsed.shots.length) mkdirSync(join(dir, 'shots'), { mode: 0o700 });
  parsed.shots.forEach((s, i) => {
    const file = `shots/${String(i + 1).padStart(2, '0')}-${s.name}`;
    writeNew(join(dir, file), s.data);
    shots.push({ file, width: s.width, height: s.height, bytes: s.data.length });
  });
  writeNew(join(dir, 'log.txt'), shortLog(parsed.fullLog));
  const result: ResultJson = {
    v: 1,
    ...base,
    counts: parsed.counts,
    failures: parsed.failures,
    steps: parsed.steps,
    shots,
    refused: parsed.refused,
    note: RESULT_NOTE,
  };
  writeNew(join(dir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
