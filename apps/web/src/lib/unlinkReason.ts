import type { WorkstationUnlinkedBy } from '@aom/shared';

/** Why a workstation is no longer linked, as one line for the person (null: nothing to say). */
export function unlinkReasonText(by: WorkstationUnlinkedBy | null | undefined): string | null {
  switch (by) {
    case 'uninstall':
      return 'Left Guildwise when the Guildwise app was uninstalled';
    case 'owner':
      return 'Unpaired by its owner';
    case 'admin':
      return 'Unpaired by an administrator';
    case 'signed_required':
      return 'Unpaired: it ran an unsigned or outdated Guildwise app';
    default:
      return null;
  }
}
