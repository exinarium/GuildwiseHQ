import { DEFAULT_CEO_NAME } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { fullPowerText } from '../components/ceo/CeoChatExtras.tsx';
import { notAnsweredReason } from '../components/chat/MessageList.tsx';
import { type RunnerCliSource, runnerCommandString } from '../components/workstations/RunnerCommand.tsx';
import { CHAT_ERROR_CODES, chatErrorText } from '../lib/chatErrorText.ts';

const TODAY_LOCAL_TURN =
  'Grace did not carry out this standing order: a full-power turn has to be opened on the computer that runs Grace first, and none was open. Open one there with `guildwise-runner ceo turn` before the order comes up again.';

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

  it('local_turn_required names the command of a named instance, the same one the full-power line shows', () => {
    const w: RunnerCliSource = { localAuthority: { shortCli: 'guildwise-runner-uat' } };
    const text = chatErrorText('local_turn_required', 'Grace', w);
    expect(runnerCommandString(w, 'ceo turn')).toBe('guildwise-runner-uat ceo turn');
    expect(text).toContain(`\`${runnerCommandString(w, 'ceo turn')}\``);
    expect(text).not.toContain('`guildwise-runner ceo turn`');
    expect(text).toBe(
      TODAY_LOCAL_TURN.replace('`guildwise-runner ceo turn`', '`guildwise-runner-uat ceo turn`'),
    );
    expect(fullPowerText({ state: 'off', workstationName: 'uat' }, 'Grace', w)).toContain(
      '`guildwise-runner-uat ceo full-power on`',
    );
    expect(notAnsweredReason('local_turn_required', 'Grace', w)).toBe(text);
  });

  it('local_turn_required names the full form a computer reported when it has no short command', () => {
    const cli = 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner';
    const w: RunnerCliSource = { localAuthority: { cli } };
    expect(chatErrorText('local_turn_required', 'Grace', w)).toContain(`\`${cli} ceo turn\``);
  });

  it("local_turn_required keeps today's text when the command of the computer is not known", () => {
    for (const w of [
      null,
      undefined,
      { localAuthority: null },
      { localAuthority: { cli: 'guildwise-runner' } },
    ])
      expect(chatErrorText('local_turn_required', 'Grace', w as RunnerCliSource)).toBe(TODAY_LOCAL_TURN);
    expect(notAnsweredReason('local_turn_required', 'Grace')).toBe(TODAY_LOCAL_TURN);
  });

  it('passes a reason it does not know through as it is', () => {
    expect(chatErrorText('Codex exited with code 1')).toBe('Codex exited with code 1');
  });
});
