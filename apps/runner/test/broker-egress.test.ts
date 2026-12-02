import { describe, expect, it } from 'vitest';
import { outerEgress } from '../src/box/egress-allow.ts';

/** GWP-6: the git broker is the runner's own work; the box still gets no loopback or LAN endpoint, tunnel or literal address. */
describe('the box egress stays free of loopback and LAN endpoints', () => {
  it('privateEndpoints is empty for loopback, private and registered-host remotes, and literals add nothing', () => {
    const e = outerEgress(
      ['ssh://git@127.0.0.1:2222/acme/web.git', 'git@10.0.0.5:acme/api.git', 'https://[fd00::5]/x.git'],
      ['192.168.1.2', '127.0.0.1:2200'],
    );
    expect(e.privateEndpoints).toEqual([]);
    expect(e.endpoints).toEqual([]);
    expect(e.hosts).toEqual([]);
  });
  it('a public name is still reachable, never a literal', () => {
    const e = outerEgress(['git@git.example.com:acme/web.git'], []);
    expect(e.privateEndpoints).toEqual([]);
    expect(e.endpoints).toEqual(['git.example.com:22']);
  });
});
