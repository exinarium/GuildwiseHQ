import { hostname, platform } from 'node:os';
import { type AppPairRequest, type PairResult, RunnerPairRequestSchema } from '@aom/shared';
import {
  PairingLinkRefusedError,
  pairWithServer,
  RelinkRefusedError,
  SignedRunnerRequiredError,
} from '../pair-request.ts';
import { entryDir } from '../pairings.ts';
import { redactSecrets } from '../redact.ts';
import { writeOffers } from '../setup/offers.ts';
import { currentReleaseProof } from '../update/proof.ts';
import { RUNNER_VERSION } from '../version.ts';

/**
 * The desktop app's pairing (app API `POST pair`): the same request as `pair`, with a typed code or a download link's
 * token (exactly one), answered in one plain sentence and, when it fails, why.
 */
export async function pairForApp(
  root: string,
  req: AppPairRequest,
  opts: { fetch?: typeof fetch } = {},
): Promise<PairResult> {
  const name = req.name ?? hostname();
  const byLink = typeof req.linkToken === 'string';
  if (byLink === (typeof req.code === 'string'))
    return {
      ok: false,
      error: 'pairing_failed',
      detail: 'Send a pairing code or a download link, not both.',
    };
  try {
    const release = currentReleaseProof(RUNNER_VERSION);
    const body = RunnerPairRequestSchema.parse({
      ...(byLink ? { linkToken: req.linkToken } : { code: req.code }),
      name,
      platform: platform(),
      hostname: hostname(),
      runnerVersion: RUNNER_VERSION,
      ...(release ? { release } : {}),
    });
    const { paired, added } = await pairWithServer({
      root,
      server: req.server,
      name,
      body,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    if (paired.setupOffers)
      try {
        writeOffers(entryDir(root, added.entry), paired.setupOffers);
      } catch {
        // the next welcome brings them again
      }
    return { ok: true, detail: 'This computer is connected.' };
  } catch (err) {
    if (err instanceof PairingLinkRefusedError)
      return {
        ok: false,
        error: 'pairing_link_refused',
        reason: err.reason,
        detail:
          err.reason === 'used'
            ? 'This download link was already used.'
            : err.reason === 'expired'
              ? 'This download link is older than 30 minutes.'
              : 'This download link did not work.',
      };
    if (err instanceof RelinkRefusedError)
      return {
        ok: false,
        error: 'relink_refused',
        detail: byLink
          ? 'Nothing was changed. Use a download link or pairing code made while signed in to the same account.'
          : 'Nothing was changed. Use a pairing code made while signed in to the same account.',
      };
    if (err instanceof SignedRunnerRequiredError)
      return {
        ok: false,
        error: 'signed_runner_required',
        detail: redactSecrets(err.message).slice(0, 600),
      };
    return {
      ok: false,
      error: 'pairing_failed',
      detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 600),
    };
  }
}
