import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keyFileForm, type PgpRun, PgpTool } from '../src/toolchain/pgp-verify.ts';
import { tmp } from './helpers.ts';

/** The keyring for gpgv: an armoured key that does not dearmor is a failure, never the raw file used anyway. */

const ARMORED = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmQENBGZ\n-----END PGP PUBLIC KEY BLOCK-----\n';

function tool(run: PgpRun): PgpTool {
  const bin = tmp();
  writeFileSync(join(bin, 'gpg'), '');
  writeFileSync(join(bin, 'gpgv'), '');
  const t = PgpTool.discover({ dirs: [bin], boxed: false, run });
  if (!t) throw new Error('no tool');
  return t;
}

describe('makeKeyring', () => {
  it('returns the failure when gpg --dearmor fails on an armoured key', async () => {
    const work = tmp();
    const key = join(work, 'key.asc');
    writeFileSync(key, ARMORED);
    const calls: string[][] = [];
    const t = tool(async (_cmd, args) => {
      calls.push(args);
      return { code: 2, stdout: '', stderr: 'gpg: no valid OpenPGP data found.\n' };
    });
    const r = await t.makeKeyring(work, key);
    expect(r).toEqual({
      ok: false,
      reason: 'gpg could not take the armour off the key file: gpg: no valid OpenPGP data found.',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--dearmor');
  });

  it('a dearmor that exits 0 but writes no keyring is a failure too', async () => {
    const work = tmp();
    const key = join(work, 'key.asc');
    writeFileSync(key, `\n  ${ARMORED}`);
    const t = tool(async () => ({ code: 0, stdout: '', stderr: '' }));
    expect(await t.makeKeyring(work, key)).toMatchObject({ ok: false });
  });

  it('uses the dearmored keyring when gpg writes it', async () => {
    const work = tmp();
    const key = join(work, 'key.asc');
    writeFileSync(key, ARMORED);
    const t = tool(async (_cmd, args) => {
      const out = args[args.indexOf('--output') + 1];
      if (out) writeFileSync(out, Buffer.from([0x99, 0x01, 0x0d]));
      return { code: 0, stdout: '', stderr: '' };
    });
    expect(await t.makeKeyring(work, key)).toEqual({ ok: true, keyring: join(work, 'keyring.gpg') });
  });

  it('uses a binary key file as it is, without running gpg', async () => {
    const work = tmp();
    const key = join(work, 'key.gpg');
    writeFileSync(key, Buffer.from([0x99, 0x01, 0x0d, 0x04]));
    let ran = false;
    const t = tool(async () => {
      ran = true;
      return { code: 2, stdout: '', stderr: '' };
    });
    expect(await t.makeKeyring(work, key)).toEqual({ ok: true, keyring: key });
    expect(ran).toBe(false);
  });

  it('refuses a key file that is neither armoured nor binary OpenPGP', async () => {
    const work = tmp();
    const key = join(work, 'key.txt');
    writeFileSync(key, 'hello, not a key\n');
    const t = tool(async () => ({ code: 0, stdout: '', stderr: '' }));
    expect(await t.makeKeyring(work, key)).toMatchObject({ ok: false });
  });
});

describe('keyFileForm', () => {
  it('tells armoured, binary and other files apart', () => {
    const d = tmp();
    const f = (name: string, data: string | Buffer) => {
      writeFileSync(join(d, name), data);
      return join(d, name);
    };
    expect(keyFileForm(f('a.asc', ARMORED))).toBe('armored');
    expect(keyFileForm(f('b.gpg', Buffer.from([0xc6, 0x01])))).toBe('binary');
    expect(keyFileForm(f('c.txt', 'text'))).toBe('other');
    expect(keyFileForm(f('e', ''))).toBe('other');
    expect(keyFileForm(f('sig.asc', '-----BEGIN PGP SIGNATURE-----\n'))).toBe('other');
    expect(keyFileForm(join(d, 'missing'))).toBe('other');
  });
});
