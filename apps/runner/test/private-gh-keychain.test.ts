import { describe, expect, it } from 'vitest';
import {
  defaultGhKeychain,
  type GhKeychain,
  guardGhKeychainSlot,
  securityKeychain,
} from '../src/forge/private-gh.ts';

/** A stubbed `/usr/bin/security` over an in-memory login Keychain, recording every call. */
function fakeSecurity(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const k = (s: string, a: string) => `${s}|${a}`;
  const unquote = (w: string) => w.replace(/^'|'$/g, '').replace(/'"'"'/g, "'");
  const exec = {
    async run(cmd: string, args: string[], o: { input?: string } = {}) {
      calls.push({ cmd, args, ...(o.input !== undefined ? { input: o.input } : {}) });
      const [op] = args;
      if (op === 'find-generic-password') {
        const v = items.get(k(args[2] ?? '', args[4] ?? ''));
        return v === undefined ? { exitCode: 44, stdout: '' } : { exitCode: 0, stdout: `${v}\n` };
      }
      if (op === 'delete-generic-password') {
        return items.delete(k(args[2] ?? '', args[4] ?? ''))
          ? { exitCode: 0, stdout: '' }
          : { exitCode: 44, stdout: '' };
      }
      if (op === '-i') {
        const m =
          /^add-generic-password -U -s ('(?:[^']|'"'"')*') -a ('(?:[^']|'"'"')*') -w ('(?:[^']|'"'"')*')\n$/.exec(
            o.input ?? '',
          );
        if (!m) return { exitCode: 1, stdout: '' };
        items.set(k(unquote(m[1] ?? ''), unquote(m[2] ?? '')), unquote(m[3] ?? ''));
        return { exitCode: 0, stdout: '' };
      }
      return { exitCode: 1, stdout: '' };
    },
  };
  return { exec, items, calls };
}

describe('the macOS Keychain through /usr/bin/security', () => {
  it('reads a slot, tells a missing one from an unreadable one, writes through stdin and removes', async () => {
    const f = fakeSecurity({ 'gh:github.com|': 'go-keyring-base64:dXNlcg==' });
    const kc = securityKeychain(f.exec);
    expect(await kc.read('gh:github.com', '')).toBe('go-keyring-base64:dXNlcg==');
    expect(await kc.read('gh:ghe.example.com', '')).toBeNull();
    const broken = securityKeychain({ run: async () => ({ exitCode: 51, stdout: '' }) });
    expect(await broken.read('gh:github.com', '')).toBe('unknown');
    const thrown = securityKeychain({
      run: async () => {
        throw new Error('spawn failed');
      },
    });
    expect(await thrown.read('gh:github.com', '')).toBe('unknown');

    expect(await kc.write('gh:github.com', '', "it's-a-value")).toBe(true);
    expect(f.items.get('gh:github.com|')).toBe("it's-a-value");
    // the value goes on stdin, never on argv
    const add = f.calls.find((c) => c.args[0] === '-i');
    expect(add?.cmd).toBe('/usr/bin/security');
    expect(add?.args).toEqual(['-i']);
    expect(f.calls.every((c) => !c.args.some((a) => a.includes('value')))).toBe(true);

    expect(await kc.remove('gh:github.com', '')).toBe(true);
    expect(f.items.has('gh:github.com|')).toBe(false);
    expect(await kc.remove('gh:github.com', '')).toBe(true);
  });

  it('is used on macOS only (Linux is kept off its keyring by the session bus address)', () => {
    const exec = fakeSecurity().exec;
    expect(defaultGhKeychain(exec, 'darwin')).not.toBeNull();
    expect(defaultGhKeychain(exec, 'linux')).toBeNull();
    expect(defaultGhKeychain(exec, 'win32')).toBeNull();
  });
});

describe('keeping the active gh slot across the private login', () => {
  it('puts back the user-wide token that the login cleared', async () => {
    const f = fakeSecurity({ 'gh:github.com|': 'go-keyring-base64:dXNlcg==', 'gh:github.com|me': 'mine' });
    const restore = await guardGhKeychainSlot('github.com', securityKeychain(f.exec));
    f.items.delete('gh:github.com|');
    await restore();
    expect(f.items.get('gh:github.com|')).toBe('go-keyring-base64:dXNlcg==');
    expect(f.items.get('gh:github.com|me')).toBe('mine');
  });

  it('puts back the user-wide token that the login replaced with another', async () => {
    const f = fakeSecurity({ 'gh:github.com|': 'go-keyring-base64:dXNlcg==' });
    const restore = await guardGhKeychainSlot('github.com', securityKeychain(f.exec));
    f.items.set('gh:github.com|', 'go-keyring-base64:b3RoZXI=');
    await restore();
    expect(f.items.get('gh:github.com|')).toBe('go-keyring-base64:dXNlcg==');
  });

  it('removes a slot the login filled where there was none', async () => {
    const f = fakeSecurity();
    const restore = await guardGhKeychainSlot('github.com', securityKeychain(f.exec));
    f.items.set('gh:github.com|', 'go-keyring-base64:b3du');
    await restore();
    expect(f.items.size).toBe(0);
  });

  it('writes nothing when the slot is unchanged, and runs once', async () => {
    const f = fakeSecurity({ 'gh:github.com|': 'v' });
    const restore = await guardGhKeychainSlot('github.com', securityKeychain(f.exec));
    await restore();
    await restore();
    expect(f.calls.map((c) => c.args[0])).toEqual(['find-generic-password', 'find-generic-password']);
  });

  it('leaves an unreadable slot to gh, and does nothing without a keychain', async () => {
    const writes: string[] = [];
    const kc: GhKeychain = {
      read: async () => 'unknown',
      write: async (_s, _a, v) => !!writes.push(v),
      remove: async () => !!writes.push('removed'),
    };
    const logged: string[] = [];
    const restore = await guardGhKeychainSlot('github.com', kc, (l) => logged.push(l));
    await restore();
    expect(writes).toEqual([]);
    expect(logged.join('\n')).toMatch(/gh:github\.com could not be read/);
    await (await guardGhKeychainSlot('github.com', null))();
  });

  it('logs when the slot could not be put back (never the value)', async () => {
    let value: string | null = 'secret-value';
    const kc: GhKeychain = {
      read: async () => value,
      write: async () => false,
      remove: async () => false,
    };
    const logged: string[] = [];
    const restore = await guardGhKeychainSlot('github.com', kc, (l) => logged.push(l));
    value = null;
    await restore();
    expect(logged.join('\n')).toMatch(/could not be put back/);
    expect(logged.join('\n')).not.toContain('secret-value');
  });
});
