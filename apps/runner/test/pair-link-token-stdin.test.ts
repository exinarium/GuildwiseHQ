import { describe, expect, it } from 'vitest';
import { pairCredential } from '../src/pair-request.ts';

const TOKEN = `gwpl_${'a'.repeat(43)}`;

describe('pair --link-token-stdin', () => {
  it('reads the token from stdin', async () => {
    await expect(pairCredential({ linkTokenStdin: true }, async () => `${TOKEN}\r\n`)).resolves.toEqual({
      linkToken: TOKEN,
    });
  });

  it('keeps --code as before and does not read stdin', async () => {
    let read = false;
    const out = await pairCredential({ code: 'ABCD-EFGH' }, async () => {
      read = true;
      return '';
    });
    expect(out).toEqual({ code: 'ABCD-EFGH' });
    expect(read).toBe(false);
  });

  it('refuses a value that is not a link token, without repeating it', async () => {
    const secret = 'not-a-token-but-maybe-secret';
    const err = await pairCredential({ linkTokenStdin: true }, async () => secret).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(secret);
  });

  it('refuses both or neither', async () => {
    await expect(pairCredential({ code: 'ABCD-EFGH', linkTokenStdin: true }, async () => TOKEN)).rejects.toThrow(
      /not both/,
    );
    await expect(pairCredential({}, async () => TOKEN)).rejects.toThrow(/--code/);
  });
});
