import { DEFAULT_CEO_NAME } from '@aom/shared';
import {
  type RunnerCliSource,
  runnerCommandHelp,
  runnerCommandString,
} from '../components/workstations/RunnerCommand.tsx';

const OFFLINE_TEXT =
  'This agent is offline: its computer is not connected. Nothing is queued, so send your message again once it is back.';

/** The `chat.error` codes `chatErrorText` turns into words; any other reason is shown as it is. */
export const CHAT_ERROR_CODES = [
  'workstation_offline',
  'ceo_computer_removed',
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
] as const;

/** Human text for the `chat.error` reasons the server sends (docs/ARCHITECTURE.md section 14). */
export function chatErrorText(
  reason: string,
  ceoName: string = DEFAULT_CEO_NAME,
  /** The CEO's workstation (what it reported), for its own runner command. */
  w: RunnerCliSource = null,
): string {
  switch (reason) {
    case 'workstation_offline':
      return OFFLINE_TEXT;
    case 'ceo_computer_removed':
      return `The computer ${ceoName} ran on was removed, so this message was not answered. Choose a computer for ${ceoName} on ${ceoName}'s page, or add one, then send it again.`;
    case 'simulation_workstation':
      return 'This is a simulation organization: this agent is not on its simulated computer, and real computers do not answer here. Hire the agent again on the simulated computer.';
    case 'busy':
      return 'The agent is still answering your previous message.';
    case 'project_paused':
      return 'This project is paused by an Owner or Admin: nothing new starts on it until it is resumed.';
    case 'provider_cap_reached':
      return "The organization's key for this agent's model provider has reached its monthly cap, so nothing new starts on it. An Owner or Admin can raise or override the cap under Settings > Model providers; a computer's own key is not capped.";
    case 'account_unavailable':
      return "The AI account this project chose is not available on the agent's computer right now (usage limit, signed out, not set up there, or the Guildwise app is too old). Try again later, or ask an Owner or Admin to change the project's account.";
    case 'unknown_thread':
      return 'This conversation no longer exists.';
    case 'cancelled':
      return 'Stopped.';
    case 'ba_reports_retired':
      return `${ceoName} writes your daily report now. This conversation is read-only: ask ${ceoName} instead.`;
    case 'order_not_authorized':
      return `${ceoName} did not carry out this standing order with full power: it is not marked as yours, or its wording changed after you marked it. Mark it again on the Ledger to give it full power.`;
    case 'full_power_off':
      return `${ceoName} did not carry out this standing order: full power is off on the computer that runs ${ceoName}. Turn it on there (see Help, Your CEO, Full power) before the order comes up again.`;
    case 'local_turn_required':
      // the command of that computer, or the placeholder with the help line when it reported none (as the full-power line)
      return `${ceoName} did not carry out this standing order: a full-power turn has to be opened on the computer that runs ${ceoName} first, and none was open. Open one there with \`${runnerCommandString(w, 'ceo turn')}\` before the order comes up again.${runnerCommandHelp(w)}`;
    default:
      return reason;
  }
}
