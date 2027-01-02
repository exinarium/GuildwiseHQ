import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJsonLines, readJsonLines } from './helpers.ts';

describe('JSON-lines reader', () => {
  it('gives one record for a complete line plus a partly written one, and does not throw', () => {
    expect(parseJsonLines('{"a":1}\n{"b":"unterm')).toEqual([{ a: 1 }]);
  });

  it('gives both records once the partial line is completed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jsonl-'));
    try {
      const f = join(dir, 'calls.jsonl');
      writeFileSync(f, '{"a":1}\n{"b":"two');
      expect(readJsonLines(f)).toEqual([{ a: 1 }]);
      appendFileSync(f, '"}\n');
      expect(readJsonLines(f)).toEqual([{ a: 1 }, { b: 'two' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives none for an empty or missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jsonl-'));
    try {
      const f = join(dir, 'calls.jsonl');
      expect(readJsonLines(f)).toEqual([]);
      writeFileSync(f, '');
      expect(readJsonLines(f)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still throws on a complete line that is not JSON', () => {
    expect(() => parseJsonLines('{"a":1}\nnot json\n')).toThrow();
  });
});
