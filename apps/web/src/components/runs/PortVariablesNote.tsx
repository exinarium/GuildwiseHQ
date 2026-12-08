import { describePortVariables, detectHardcodedPorts, fixedPorts, type RunService } from '@aom/shared';
import { Callout } from '../ui.tsx';

/**
 * The variables the runner gives every start step and service (each environment gets its own free ports), and warnings for
 * start steps that hard-code a port: such an app cannot run next to another copy, so the second one waits in a queue.
 */
export function PortVariablesNote({ services }: { services: RunService[] }) {
  const withPorts = services.filter((s) => s.ports.length > 0);
  if (withPorts.length === 0) return null;
  const vars = describePortVariables(services);
  const hits = detectHardcodedPorts(services);
  const noVar = services.flatMap((s) =>
    fixedPorts(s)
      .filter((p) => !p.envVar)
      .map((p) => `${s.name}: port ${p.name} (${p.default})`),
  );
  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="port-variables">
      <details>
        <summary className="cursor-pointer font-medium">Variables your app can read</summary>
        <p className="mt-2 text-muted">
          Every environment gets its own free ports, so two copies can run at once. Read the port from a
          variable instead of writing a number. A start step can also write <code>${'{port}'}</code>.
        </p>
        <table className="mt-2 w-full text-left" data-testid="port-variables-table">
          <tbody>
            {vars.map((v) => (
              <tr key={v.name}>
                <td className="pr-3 align-top font-mono">{v.name}</td>
                <td className="text-muted">{v.meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      {hits.map((h) => (
        <Callout
          key={`${h.service}-${h.where}-${h.port}-${h.text}`}
          tone="warning"
          title={`${h.service}: a fixed port (${h.port})`}
          data-testid="port-warning"
        >
          The{' '}
          {h.where === 'command' ? 'start command' : h.where === 'env' ? 'environment value' : 'health check'}{' '}
          uses <code>{h.text}</code>. Two copies cannot run at once, so the second one waits in a queue.{' '}
          {h.hint}
        </Callout>
      ))}
      {noVar.length > 0 && (
        <Callout tone="info" title="Ports without a variable" data-testid="port-no-variable">
          {noVar.join('; ')}. The app cannot be told another port, so one copy runs at a time and the next
          waits until it stops. Give the port a variable (for example <code>WEB_PORT</code>) if the app can
          read it.
        </Callout>
      )}
    </div>
  );
}
