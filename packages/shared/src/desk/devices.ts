import type { DeskDecisionDevice } from '../events/desk.ts';

/**
 * How the history names the device a decision was made on. These words are not drawn on the boards and are pending
 * the owner's confirmation.
 */
export const DESK_DEVICE_LABEL: Record<DeskDecisionDevice, string> = {
  computer: 'on your computer',
  phone: 'on your phone',
  watch: 'on your watch',
  one_tap_link: 'with a one-tap link',
  passkey: 'with your passkey',
  computer_itself: 'on the computer itself',
};

/** The history words for a decision made before devices were recorded. */
export const DESK_DEVICE_NOT_RECORDED = 'device not recorded';

export function deskDeviceLabel(device: DeskDecisionDevice | null | undefined): string {
  return device ? DESK_DEVICE_LABEL[device] : DESK_DEVICE_NOT_RECORDED;
}
