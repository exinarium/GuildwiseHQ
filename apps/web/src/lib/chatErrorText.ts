const OFFLINE_TEXT =
  'This agent is offline: its workstation is not connected. Nothing is queued, so send your message again once it is back.';

/** Human text for the `chat.error` reasons the server sends (docs/ARCHITECTURE.md section 14). */
export function chatErrorText(reason: string): string {
  switch (reason) {
    case 'workstation_offline':
      return OFFLINE_TEXT;
    case 'simulation_workstation':
      return 'This is a simulation organization: this agent is not on its simulated workstation, and real workstations do not answer here. Hire the agent again on the simulated workstation.';
    case 'busy':
      return 'The agent is still answering your previous message.';
    case 'project_paused':
      return 'This project is paused by an Owner or Admin: nothing new starts on it until it is resumed.';
    case 'provider_cap_reached':
      return "The organization's key for this agent's model provider has reached its monthly cap, so nothing new starts on it. An Owner or Admin can raise or override the cap under Settings > Model providers; a workstation's own key is not capped.";
    case 'account_unavailable':
      return "The AI account this project chose is not available on the agent's workstation right now (usage limit, signed out, not set up there, or the runner is too old). Try again later, or ask an Owner or Admin to change the project's account.";
    case 'unknown_thread':
      return 'This conversation no longer exists.';
    case 'cancelled':
      return 'Stopped.';
    case 'ba_reports_retired':
      return 'The daily report is written by your CEO now. This conversation is read-only: ask your CEO instead.';
    default:
      return reason;
  }
}
