import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  anyRunnerCommand,
  RunnerCommand,
  runnerCommandString,
} from '../components/workstations/RunnerCommand.tsx';

const A = {
  localAuthority: {
    cli: 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner',
    shortCli: 'guildwise-runner',
  },
};
const B = {
  localAuthority: {
    cli: 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner',
    shortCli: null,
  },
};

describe('RunnerCommand', () => {
  it('shows the short command each workstation reported', () => {
    render(<RunnerCommand w={A} sub="passkey trust" />);
    expect(screen.getByTestId('runner-command').textContent).toBe('guildwise-runner passkey trust');
    expect(screen.queryByTestId('runner-command-help')).toBeNull();
  });

  it('shows the full form of a workstation not updated yet, never the other workstation', () => {
    render(<RunnerCommand w={B} sub="approvals passkey add" />);
    expect(screen.getByTestId('runner-command').textContent).toBe(
      'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner approvals passkey add',
    );
    expect(runnerCommandString(A, 'approve x1')).toBe('guildwise-runner approve x1');
  });

  it('falls back to a placeholder with help, never a bare program name, for an older runner', () => {
    render(<RunnerCommand w={{ localAuthority: { cli: 'guildwise-runner' } }} sub="doctor" testId="rc" />);
    expect(screen.getByTestId('rc').textContent).toBe('<runner command> doctor');
    expect(screen.getByTestId('rc-help').textContent).toMatch(/sudo -u <runner user> -H/);
    expect(anyRunnerCommand('start')).toBe('<runner command> start');
  });
});
