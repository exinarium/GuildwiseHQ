import { DeliverySetupSchema, type SetupStateDto, sshShipEnv } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStepUpHandler } from '../api/client.ts';
import { PlacesPanel } from '../components/environments/PlacesPanel.tsx';
import { looksLikeSecretKey } from '../components/environments/TargetSigningDialog.tsx';
import { ToastProvider } from '../components/ui.tsx';

// The runner signing form of a deploy target (R30): Owner only, public key only, "Confirm it's you" on save.
const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PROJECT = ID(1);
const SERVER = ID(31);
const PC = ID(21);
const KEY = 'RWTY52ThbO8DBHZ9c41CxcwPQPpDjuRWwWPkVk6Ayf7gnPaagxlQp1/H';
const PUB = `untrusted comment: minisign public key 0403EF6CE164E7D8\n${KEY}\n`;
const SECRET = `untrusted comment: minisign encrypted secret key\n${`RWRTY0Iy${'A'.repeat(200)}`}\n`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const calls: Array<{ method: string; url: string; body?: any }> = [];
let puts = 0;
let firstPutNeedsStepUp = false;

beforeEach(() => {
  calls.length = 0;
  puts = 0;
  firstPutNeedsStepUp = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (init.method === 'PUT') {
        puts += 1;
        if (firstPutNeedsStepUp && puts === 1)
          return json(
            { error: { code: 'step_up_required', message: "confirm it's you", details: { method: 'totp' } } },
            403,
          );
        return json({});
      }
      return json({});
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setStepUpHandler(async () => false);
});

const setup = DeliverySetupSchema.parse({
  environments: [
    sshShipEnv(
      {
        name: 'uat',
        label: 'Test site',
        target: 'Test server',
        host: 'uat',
        composeFile: '/opt/shop/docker-compose.yml',
        service: 'app',
        imageName: 'shop',
        imageVar: 'SHOP_IMAGE',
        healthUrl: 'https://uat.example.com/ready',
        appUrl: 'https://uat.example.com',
        database: { service: 'postgres', dir: '/opt/shop/backups' },
      },
      undefined,
    ),
  ],
});

const state = (over: { canEdit?: boolean; signing?: unknown } = {}): SetupStateDto =>
  ({
    canEdit: over.canEdit ?? true,
    canApprove: true,
    draft: null,
    current: {
      setup,
      handEdited: [],
      recipePresent: true,
      recipeStatus: 'approved',
      observedHash: 'h',
      approvedHash: 'h',
      lint: [],
      dryRunOk: ['uat'],
      dryRunMissing: [],
      custom: false,
    },
    publish: null,
    targets: [
      {
        id: SERVER,
        name: 'Test server',
        kind: 'remote_ssh',
        production: false,
        workstationId: PC,
        workstationName: 'My PC',
        workstationOnline: true,
        host: 'uat',
        appUrl: null,
        connection: { state: 'reachable', at: '2026-10-21T10:00:00.000Z', detail: null },
        keys: [],
        role: 'active',
        signing: over.signing ?? null,
      },
    ],
    workstations: [
      {
        id: PC,
        name: 'My PC',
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
  }) as unknown as SetupStateDto;

const panel = (s: SetupStateDto) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <PlacesPanel projectId={PROJECT} s={s} onAddServer={() => {}} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );

const openForm = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Guildwise app signing' }));
  return screen.findByTestId('signing-key');
};
const paste = (el: HTMLElement, text: string) => userEvent.click(el).then(() => userEvent.paste(text));

describe('the secret-key guard', () => {
  it('recognises a minisign secret key and lets a public key through', () => {
    expect(looksLikeSecretKey(SECRET)).toBe(true);
    expect(looksLikeSecretKey(`RW${'A'.repeat(100)}`)).toBe(true);
    expect(looksLikeSecretKey(PUB)).toBe(false);
    expect(looksLikeSecretKey(KEY)).toBe(false);
  });
});

describe('the runner signing form', () => {
  it('the project owner sees the button; anyone else does not', async () => {
    const owner = panel(state());
    expect(await screen.findByRole('button', { name: 'Guildwise app signing' })).toBeTruthy();
    owner.unmount();
    panel(state({ canEdit: false }));
    await screen.findByTestId('places-list');
    expect(screen.queryByRole('button', { name: 'Guildwise app signing' })).toBeNull();
  });

  it('shows the key id as the server reads it, and sends only the public key line', async () => {
    panel(state());
    const area = await openForm();
    expect((screen.getByTestId('signing-save') as HTMLButtonElement).disabled).toBe(true);
    await paste(area, PUB);
    expect((await screen.findByTestId('signing-key-id')).textContent).toContain('0403EF6CE164E7D8');
    await userEvent.click(screen.getByTestId('signing-save'));
    await waitFor(() => expect(puts).toBe(1));
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
      url: `/api/deploy-targets/${SERVER}/signing`,
      body: { signing: { publicKey: KEY, required: true, autoSign: false } },
    });
  });

  it('a text that is not a public key cannot be saved', async () => {
    panel(state());
    const area = await openForm();
    await paste(area, 'not a key');
    expect(await screen.findByText(/not a minisign public key/)).toBeTruthy();
    expect((screen.getByTestId('signing-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('refuses a pasted secret key before any request is sent', async () => {
    panel(state());
    const area = await openForm();
    await paste(area, SECRET);
    expect(await screen.findByText(/That is a secret key/)).toBeTruthy();
    expect((screen.getByTestId('signing-save') as HTMLButtonElement).disabled).toBe(true);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('prefills the current key and saves a changed switch; the stale session confirms and the save is sent again', async () => {
    const pk = KEY;
    firstPutNeedsStepUp = true;
    const asked: string[] = [];
    setStepUpHandler(async (m) => {
      asked.push(m);
      return true;
    });
    panel(
      state({
        signing: {
          required: true,
          keyId: '0403EF6CE164E7D8',
          publicKey: pk,
          artefact: 'release/manifest.json',
        },
      }),
    );
    const area = (await openForm()) as HTMLTextAreaElement;
    expect(area.value).toBe(pk);
    await userEvent.click(screen.getByTestId('signing-auto'));
    await userEvent.click(screen.getByTestId('signing-save'));
    await waitFor(() => expect(puts).toBe(2));
    expect(asked).toEqual(['totp']);
    const sent = calls.filter((c) => c.method === 'PUT');
    expect(sent[1]).toMatchObject({
      url: `/api/deploy-targets/${SERVER}/signing`,
      body: { signing: { publicKey: pk, required: true, autoSign: true } },
    });
  });

  it('shows the current artefact path and saving the key does not send or change it', async () => {
    panel(
      state({
        signing: {
          required: true,
          keyId: '0403EF6CE164E7D8',
          publicKey: KEY,
          artefact: 'dist/release.json',
        },
      }),
    );
    await openForm();
    expect((await screen.findByTestId('signing-artefact')).textContent).toBe('dist/release.json');
    await userEvent.click(screen.getByTestId('signing-save'));
    await waitFor(() => expect(puts).toBe(1));
    expect(calls.find((c) => c.method === 'PUT')?.body.signing).not.toHaveProperty('artefact');
  });

  it('says so when the person does not confirm it is them', async () => {
    const pk = KEY;
    firstPutNeedsStepUp = true;
    setStepUpHandler(async () => false);
    panel(
      state({
        signing: {
          required: true,
          keyId: '0403EF6CE164E7D8',
          publicKey: pk,
          artefact: 'release/manifest.json',
        },
      }),
    );
    await openForm();
    await userEvent.click(screen.getByTestId('signing-save'));
    expect(await screen.findByText("Confirm it's you to save the signing key.")).toBeTruthy();
  });

  it('removes signing with a null body', async () => {
    const pk = KEY;
    panel(
      state({
        signing: {
          required: true,
          keyId: '0403EF6CE164E7D8',
          publicKey: pk,
          artefact: 'release/manifest.json',
        },
      }),
    );
    await openForm();
    await userEvent.click(screen.getByTestId('signing-remove'));
    await userEvent.click(screen.getByTestId('signing-remove-confirm'));
    await waitFor(() => expect(puts).toBe(1));
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ signing: null });
  });
});
