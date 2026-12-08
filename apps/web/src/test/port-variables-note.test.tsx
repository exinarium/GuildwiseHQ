import { RunServiceSchema } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PortVariablesNote } from '../components/runs/PortVariablesNote.tsx';

const svc = (o: Record<string, unknown>) =>
  RunServiceSchema.parse({ repoId: '0192f3a0-0000-7000-8000-000000000001', cmd: ['node', 'x.js'], ...o });

describe('port variables note', () => {
  it('lists the variables the app can read', () => {
    render(
      <PortVariablesNote
        services={[
          svc({ name: 'server', ports: [{ name: 'http', default: 4600, envVar: 'AOM_PORT' }] }),
          svc({ name: 'web', ports: [{ name: 'web', default: 5173, envVar: 'AOM_WEB_PORT' }] }),
        ]}
      />,
    );
    const table = screen.getByTestId('port-variables-table');
    for (const name of ['PORT', 'WEB_PORT', 'API_PORT', 'BASE_URL', 'API_URL', 'AOM_PORT'])
      expect(table).toHaveTextContent(name);
    expect(screen.queryByTestId('port-warning')).toBeNull();
  });

  it('warns when a start step hard-codes a port, and when a port has no variable', () => {
    render(
      <PortVariablesNote
        services={[
          svc({
            name: 'web',
            cmd: ['vite', '--port', '5173'],
            ports: [{ name: 'web', default: 5173 }],
          }),
        ]}
      />,
    );
    expect(screen.getByTestId('port-warning')).toHaveTextContent('--port 5173');
    expect(screen.getByTestId('port-no-variable')).toHaveTextContent('web: port web (5173)');
  });

  it('shows nothing for an app without ports', () => {
    const { container } = render(<PortVariablesNote services={[svc({ name: 'worker' })]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
