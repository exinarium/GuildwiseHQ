import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolverMount, under } from '../src/box/resolver.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function fake() {
  const root = tmp('resolver');
  const sys = join(root, 'run', 'systemd');
  mkdirSync(join(sys, 'resolve'), { recursive: true });
  mkdirSync(join(root, 'etc'), { recursive: true });
  return {
    root,
    sys,
    stub: join(sys, 'resolve', 'stub-resolv.conf'),
    conf: join(root, 'etc', 'resolv.conf'),
  };
}

describe('resolverMount', () => {
  it('under matches the folder itself and its children only', () => {
    expect(under('/a/b', '/a')).toBe(true);
    expect(under('/a', '/a')).toBe(true);
    expect(under('/ab', '/a')).toBe(false);
  });

  it('binds the file a link into a masked dir resolves to', () => {
    const h = fake();
    writeFileSync(h.stub, 'nameserver 127.0.0.53\n');
    symlinkSync(h.stub, h.conf);
    expect(resolverMount(h.conf, [h.sys], [])).toEqual({ bind: h.stub });
  });

  it('needs nothing for a plain file', () => {
    const h = fake();
    writeFileSync(h.conf, 'nameserver 1.1.1.1\n');
    expect(resolverMount(h.conf, [h.sys], [])).toEqual({});
  });

  it('reports a dangling link into a masked dir', () => {
    const h = fake();
    symlinkSync(join(h.sys, 'resolve', 'gone.conf'), h.conf);
    expect(resolverMount(h.conf, [h.sys], []).problem).toContain('points into masked');
  });

  it('reports a dangling link outside the masks and a missing file', () => {
    const h = fake();
    symlinkSync(join(h.root, 'gone.conf'), h.conf);
    expect(resolverMount(h.conf, [h.sys], []).problem).toMatch(
      /points at .*gone\.conf, which does not exist/,
    );
    expect(resolverMount(join(h.root, 'etc', 'none'), [h.sys], []).problem).toMatch(/does not exist$/);
  });

  it('refuses a folder and a target in another masked path', () => {
    const h = fake();
    symlinkSync(join(h.sys, 'resolve'), h.conf);
    expect(resolverMount(h.conf, [h.sys], []).problem).toContain('not a regular file');
    const h2 = fake();
    writeFileSync(h2.stub, 'x');
    symlinkSync(h2.stub, h2.conf);
    expect(resolverMount(h2.conf, [], [h2.sys]).problem).toContain('points into a masked path');
  });

  it('visible roots: a target outside them is hidden, one inside is not', () => {
    const h = fake();
    writeFileSync(h.stub, 'x');
    symlinkSync(h.stub, h.conf);
    expect(resolverMount(h.conf, [], [], [join(h.root, 'etc')])).toEqual({ bind: h.stub });
    expect(resolverMount(h.conf, [], [], [h.root])).toEqual({});
  });
});
