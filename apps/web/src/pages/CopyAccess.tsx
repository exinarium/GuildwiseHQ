import { COPY_ADDRESS_WORDS } from '@aom/shared';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { z } from 'zod';
import { post } from '../api/client.ts';

const AnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redirect'), url: z.string() }),
  z.object({ kind: z.literal('refused') }),
]);

/**
 * The app's half of the first visit to a test copy's address: the visitor is signed in here (the sign-in page sends
 * them back), the server decides whether they are the owner, and the owner is sent on to the copy. Everyone else sees the
 * refusal, with no hint whether the address exists.
 */
export default function CopyAccess() {
  const [params] = useSearchParams();
  const host = params.get('host') ?? '';
  const path = params.get('path') ?? '/';
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    let live = true;
    post('/copy-access/authorize', { host, path }, AnswerSchema)
      .then((a) => {
        if (!live) return;
        if (a.kind === 'redirect') window.location.replace(a.url);
        else setRefused(true);
      })
      .catch(() => live && setRefused(true));
    return () => {
      live = false;
    };
  }, [host, path]);
  return (
    <main
      className="mx-auto grid min-h-[60vh] max-w-md place-items-center p-6 text-center"
      data-testid="copy-access"
    >
      {refused ? (
        <p className="text-lg font-semibold" data-testid="copy-access-refused">
          {COPY_ADDRESS_WORDS.refused}
        </p>
      ) : (
        <p className="text-muted">Opening the test copy…</p>
      )}
    </main>
  );
}
