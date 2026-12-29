import { workstationApi } from './workstation-api';

export function Labels({ kind }: { kind: 'workstation' | 'runner' }) {
  const runner = workstationApi.runner;
  if (kind === 'workstation') return null;
  return (
    <div data-testid="runner-card" className="workstation-card">
      <button type="button">Add a computer</button>
      <code>guildwise-runner doctor</code>
      <p>
        Run `aom-runner` on {runner.name}. Ask an agent, or see 3 agents at work.
      </p>
      <a href="/settings/workstations">Computers</a>
    </div>
  );
}
