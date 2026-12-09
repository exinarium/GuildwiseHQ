import { DeliverySetupSchema, type SetupStateDto, sshShipEnv } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvironmentCard } from '../components/environments/EnvironmentCard.tsx';
import { allEnvironments, placesOf } from '../components/environments/model.ts';
import { ToastProvider } from '../components/ui.tsx';

// An environment that rebuilds several parts on a server cannot be moved to another server yet: the move only knows the app's
// own settings line. The card offers no move, and the Change server dialog says why.
const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PROJECT = ID(1);
const WS = ID(20);
const SERVER = ID(31);
const OTHER = ID(32);

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({})),
  );
});
afterEach(() => vi.unstubAllGlobals());

const live = (parts: boolean) => {
  const env = sshShipEnv(
    {
      name: 'production',
      label: 'Live site',
      target: 'Live site',
      host: 'prod',
      composeFile: '/opt/shop/docker-compose.yml',
      service: 'app',
      imageName: 'shop',
      imageVar: 'SHOP_IMAGE',
      envSwitch: true,
      healthUrl: 'https://shop.example.com/ready',
      appUrl: 'https://shop.example.com',
      database: { service: 'postgres', dir: '/opt/shop/backups' },
    },
    undefined,
  );
  return DeliverySetupSchema.parse({
    environments: [
      parts
        ? {
            ...env,
            app: {
              ...env.app,
              alsoRebuild: [{ service: 'worker', imageName: 'shop-worker', imageVar: 'WORKER_IMAGE' }],
            },
          }
        : env,
    ],
  });
};

const target = (id: string, name: string) => ({
  id,
  name,
  kind: 'remote_ssh' as const,
  production: id === SERVER,
  workstationId: WS,
  workstationName: 'Office PC',
  workstationOnline: true,
  host: `alias-${name}`,
  appUrl: null,
  connection: { state: 'reachable' as const, at: '2026-10-21T10:00:00.000Z', detail: null },
  keys: [],
  role: 'active' as const,
});

const state = (parts: boolean): SetupStateDto =>
  ({
    canEdit: true,
    canApprove: true,
    draft: null,
    current: {
      setup: live(parts),
      handEdited: [],
      recipePresent: true,
      recipeStatus: 'approved',
      observedHash: 'h',
      approvedHash: 'h',
      lint: [],
      dryRunOk: ['production'],
      dryRunMissing: [],
      custom: false,
    },
    publish: null,
    targets: [target(SERVER, 'Live site'), target(OTHER, 'Spare server')],
    workstations: [
      {
        id: WS,
        name: 'Office PC',
        connected: true,
        mine: true,
        canProbe: true,
        blocked: null,
        canConnect: true,
        canMove: true,
      },
    ],
    probes: [],
    writeBlocked: null,
    scan: null,
    scanProblem: null,
    proposal: null,
    generator: 'setup-1.4',
    improvedAvailable: false,
  }) as SetupStateDto;

const card = (s: SetupStateDto) => {
  const item = allEnvironments(s).find((e) => e.env.name === 'production')!;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <ul>
            <EnvironmentCard
              projectId={PROJECT}
              s={s}
              env={item.env}
              draft={false}
              places={placesOf(s)}
              status={undefined}
              hasPlan={false}
              labelOf={(n) => n}
              changesSinceApproval={[]}
              onAdvanced={() => {}}
            />
          </ul>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
};

const openChangeServer = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'More for Live site' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Change server' }));
  return screen.findByTestId('change-place-dialog');
};

describe('moving an environment to another server', () => {
  it('the app alone with its settings line can be moved', async () => {
    card(state(false));
    expect(screen.getByTestId('env-move-production')).toBeInTheDocument();
    await openChangeServer();
    expect(screen.getByTestId('change-move')).toBeInTheDocument();
    expect(screen.queryByTestId('move-blocked')).toBeNull();
  });

  it('several rebuilt parts: no move on the card, and the Change server dialog says why', async () => {
    card(state(true));
    expect(screen.queryByTestId('env-move-production')).toBeNull();
    await openChangeServer();
    expect(screen.queryByTestId('change-move')).toBeNull();
    expect(screen.getByTestId('move-blocked')).toHaveTextContent(
      'Moving an environment that rebuilds several parts to another server is not available yet.',
    );
  });
});
