import { describe, expect, it } from 'vitest';
import { INTEGRATION_KINDS } from '../src/integrations/registry.ts';

/** Every text of the registry, with commands (`{runner} …`) and `backticked` names left out. */
function texts(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) texts(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) texts(x, out);
  return out;
}

describe('the Integrations page texts use plain words', () => {
  const prose = texts(INTEGRATION_KINDS)
    .filter((t) => /\s/.test(t) && !t.startsWith('{runner}'))
    .map((t) => t.replace(/`[^`]*`/g, ''));

  it('say computer, never workstation', () => {
    expect(prose.filter((t) => /workstation/i.test(t))).toEqual([]);
    expect(prose.some((t) => /this computer only/.test(t))).toBe(true);
  });

  it('say the Guildwise app, never runner', () => {
    expect(prose.filter((t) => /\brunner\b/i.test(t))).toEqual([]);
    expect(prose.some((t) => /with the key of the Guildwise app, this computer only/.test(t))).toBe(true);
  });
});
