import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import '../zod-config.ts';

describe('zod under the server content security policy', () => {
  it('runs zod without code generation', () => {
    expect(z.config().jitless).toBe(true);
  });

  it('loads the zod config before anything else in main.tsx', () => {
    const first = readFileSync(join(__dirname, '..', 'main.tsx'), 'utf8').split(/\r?\n/)[0];
    expect(first).toBe("import './zod-config.ts';");
  });

  it('still accepts valid input and rejects invalid input', () => {
    const schema = z.object({ name: z.string().min(1), count: z.number().int() });
    expect(schema.safeParse({ name: 'a', count: 2 }).success).toBe(true);
    expect(schema.safeParse({ name: '', count: 2 }).success).toBe(false);
    expect(schema.safeParse({ name: 'a', count: 1.5 }).success).toBe(false);
    expect(schema.parse({ name: 'a', count: 2, extra: true })).toEqual({ name: 'a', count: 2 });
  });
});
