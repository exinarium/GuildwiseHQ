import { describe, expect, it } from 'vitest';
import { devopsBoxPrivateEndpoints, devopsBoxRefuseHost } from '../src/adapters/harness-session.ts';
import {
  boxRefusal,
  DEVOPS_BOX_NOTE,
  devopsBoxNote,
  OUTSIDE_HINT,
  outsideWay,
} from '../src/devops/requests.ts';
import type { EgressRoute } from '../src/sandbox/egress-proxy.ts';

/** GWP-519: the box messages decide the way out from one outer rule; the DevOps box's private endpoints. */

const PROBLEM =
  "DevOps needs its approval ceiling, which cannot be held here: the runner's command guard cannot be put in front of opencode's shell on this workstation (no bash)";

describe('GWP-519: the way out of the box messages', () => {
  it('with an outer problem none of them offers aom devops-outside; each names the problem and aom devops-done', () => {
    for (const text of [
      outsideWay(PROBLEM), // M1, M2, M3
      boxRefusal('toolchain ensure node', PROBLEM),
      devopsBoxNote(PROBLEM),
    ]) {
      expect(text).not.toContain('aom devops-outside --needs');
      expect(text).toContain(PROBLEM);
      expect(text).toContain('aom devops-done');
    }
    expect(outsideWay(PROBLEM)).toBe(
      `This request cannot leave the inner box: ${PROBLEM}. Report what could not be done in \`aom devops-done\`.`,
    );
  });

  it('without one, each offers the ask and says the yes continues in the outer safety box', () => {
    for (const text of [outsideWay(null), outsideWay(), boxRefusal('git.push', null), DEVOPS_BOX_NOTE]) {
      expect(text).toContain(OUTSIDE_HINT);
      expect(text).toContain('outer safety box');
      expect(text).not.toMatch(/continues outside the box/);
    }
    // quiet-approvals pins this substring
    expect(boxRefusal('git.push')).toContain('aom devops-outside --needs');
  });
});

describe('GWP-519: private endpoints of a DevOps box', () => {
  const route = (upstream: string): EgressRoute => ({ prefix: '/r', upstream }) as unknown as EgressRoute;
  const LIST = ['192.168.1.20:11434', '10.0.0.5:8080', '[::1]:9000', 'nas.lan:443'];

  it('keeps only the entries its model routes go to', () => {
    expect(devopsBoxPrivateEndpoints([route('http://192.168.1.20:11434/v1')], LIST)).toEqual([
      '192.168.1.20:11434',
    ]);
    expect(devopsBoxPrivateEndpoints([route('http://[0:0:0:0:0:0:0:1]:9000/')], LIST)).toEqual([
      '[::1]:9000',
    ]);
    expect(devopsBoxPrivateEndpoints([route('https://nas.lan/v1')], LIST)).toEqual(['nas.lan:443']);
    expect(devopsBoxPrivateEndpoints([route('http://192.168.1.20:8080/')], LIST)).toEqual([]);
    expect(devopsBoxPrivateEndpoints([], LIST)).toEqual([]);
    expect(devopsBoxPrivateEndpoints([route('http://127.0.0.1:11434')], [])).toEqual([]);
  });

  it('refuses the routes own hosts and the model APIs for direct traffic', () => {
    const refuse = devopsBoxRefuseHost([route('http://192.168.1.20:11434/v1'), route('https://Nas.LAN/v1')]);
    expect(refuse('192.168.1.20')).toBe(true);
    expect(refuse('nas.lan.')).toBe(true);
    expect(refuse('NAS.lan')).toBe(true);
    expect(refuse('api.openai.com')).toBe(true);
    expect(refuse('10.0.0.5')).toBe(false);
    expect(refuse('registry.npmjs.org')).toBe(false);
  });
});
