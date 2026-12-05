import { describe, expect, it } from 'vitest';
import {
  answersFromEnv,
  buildEnv,
  emptyAnswers,
  gateRequiresCi,
  withCiRequirement,
} from '../components/environments/answers.ts';

const answers = (role: 'test' | 'live', extra = {}) => ({
  ...emptyAnswers(role, role === 'test' ? 'Test site' : 'Live site'),
  hosting: 'this_computer' as const,
  stackPath: '/home/u/shop/docker-compose.yml',
  appService: 'app',
  imageName: 'shop',
  ...extra,
});

const CI = { checksPassed: 'ci', sameCommit: true };

describe('the wizard and the CI gate', () => {
  it('a test site that waits for CI gets only the CI requirement, and stays a test site when edited again', () => {
    const env = buildEnv(answers('test', { requireCi: true }));
    expect(env.gate).toEqual({ requires: [CI] });
    const again = answersFromEnv(env, { production: false });
    expect(again.role).toBe('test');
    expect(again.requireCi).toBe(true);
    // a gate with only ci is not "the test site first"
    expect(again.requireTestFirst).toBe(false);
    // saving it unchanged keeps the gate (the old trap rewrote or dropped it)
    expect(buildEnv({ ...again, hosting: 'this_computer' }).gate).toEqual({ requires: [CI] });
  });

  it('unticking CI takes the requirement out', () => {
    const env = buildEnv(answers('test', { requireCi: true }));
    const again = { ...answersFromEnv(env, { production: false }), requireCi: false };
    expect(buildEnv(again).gate).toBe('none');
  });

  it('a test site without CI keeps no gate (as before)', () => {
    expect(buildEnv(answers('test')).gate).toBe('none');
    expect(gateRequiresCi(buildEnv(answers('test')).gate)).toBe(false);
  });

  it('a live site keeps its own rules and adds CI next to them', () => {
    const plain = buildEnv(answers('live', { testEnv: 'test-site' }));
    const withCi = buildEnv(answers('live', { testEnv: 'test-site', requireCi: true }));
    const plainReq = typeof plain.gate === 'object' ? plain.gate.requires : [];
    expect(typeof withCi.gate === 'object' && withCi.gate.requires).toEqual([...plainReq, CI]);
    const again = answersFromEnv(withCi, { production: true });
    expect(again.requireCi).toBe(true);
    expect(again.requireTestFirst).toBe(plainReq.length > 0);
  });

  it('withCiRequirement keeps other requirements, never doubles CI and leaves a named preset alone', () => {
    const gate = { requires: [{ envHealthy: 'uat', sameCommit: true, forMinutes: 10 }, CI] } as never;
    expect(withCiRequirement(gate, true)).toEqual(gate);
    expect(withCiRequirement(gate, false)).toEqual({
      requires: [{ envHealthy: 'uat', sameCommit: true, forMinutes: 10 }],
    });
    expect(withCiRequirement('none', true)).toEqual({ requires: [CI] });
    expect(withCiRequirement('strict' as never, true)).toBe('strict');
  });
});
