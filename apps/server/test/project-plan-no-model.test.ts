import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');
const FILES = ['commands/project-plan.ts', 'routes/project-plan.ts'];
const FORBIDDEN = [
  /assistant\//,
  /provider-keys\//,
  /@anthropic-ai\//,
  /\bopenai\b/,
  /@google\/genai/,
  /\bfetch\(/,
];

describe('the project plan on the server makes no model call', () => {
  it.each(FILES)('%s imports no model or provider code and calls nothing outside', (file) => {
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const re of FORBIDDEN) expect(text, `${file} matches ${re}`).not.toMatch(re);
  });

  it('the draft table has no column for a sign-in', () => {
    const sql = readFileSync(join(SRC, '..', 'migrations', '3049_project_plan_drafts.sql'), 'utf8');
    const table = sql.slice(sql.indexOf('CREATE TABLE'), sql.indexOf(');'));
    expect(table).not.toMatch(/token|password|secret|credential|api_key/i);
  });
});
