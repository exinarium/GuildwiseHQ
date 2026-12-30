import { DEFAULT_CEO_NAME } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { CHAT_ERROR_CODES, chatErrorText } from '../lib/chatErrorText.ts';

describe('chatErrorText', () => {
  it('turns every code it knows into words; no code falls through to the default', () => {
    for (const code of CHAT_ERROR_CODES) expect(chatErrorText(code), code).not.toBe(code);
  });

  it('keeps the codes the server sends exactly as they are', () => {
    expect([...CHAT_ERROR_CODES]).toEqual([
      'workstation_offline',
      'simulation_workstation',
      'busy',
      'project_paused',
      'provider_cap_reached',
      'account_unavailable',
      'unknown_thread',
      'cancelled',
      'ba_reports_retired',
      'order_not_authorized',
      'full_power_off',
      'local_turn_required',
    ]);
    expect(chatErrorText('cancelled')).toBe('Stopped.');
  });

  it("the CEO's refused standing orders, with the default and a custom CEO name", () => {
    expect(chatErrorText('order_not_authorized')).toBe(
      `${DEFAULT_CEO_NAME} did not carry out this standing order with full power: it is not marked as yours, or its wording changed after you marked it. Mark it again on the Ledger to give it full power.`,
    );
    expect(chatErrorText('full_power_off', 'Grace')).toBe(
      'Grace did not carry out this standing order: full power is off on the computer that runs Grace. Turn it on there (see Help, Your CEO, Full power) before the order comes up again.',
    );
    expect(chatErrorText('local_turn_required', 'Grace')).toBe(
      'Grace did not carry out this standing order: a full-power turn has to be opened on the computer that runs Grace first, and none was open. Open one there with `guildwise-runner ceo turn` before the order comes up again.',
    );
  });

  it('passes a reason it does not know through as it is', () => {
    expect(chatErrorText('Codex exited with code 1')).toBe('Codex exited with code 1');
  });
});
