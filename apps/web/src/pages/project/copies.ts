import type { CopyAddressDto } from '@aom/shared';

/** The address (B7) of a test copy: the card's own one, or the starter's for a copy started by hand; never an empty one. */
export function addressOf(
  run: { purpose: string; cardRef: string | null },
  copies: CopyAddressDto[],
): CopyAddressDto | null {
  const found = run.cardRef
    ? copies.find((c) => c.kind === 'card' && c.card?.ref === run.cardRef)
    : run.purpose === 'manual'
      ? copies.find((c) => c.kind === 'starter')
      : undefined;
  return found && found.state !== 'empty' ? found : null;
}
