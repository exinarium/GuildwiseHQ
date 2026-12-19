import type { APIRequestContext, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import { SoftAuthenticator } from '../../apps/server/test/helpers/webauthn.ts';
import { BASE_URL } from './env.ts';

/**
 * Approving a merge, an approval step or a release needs a passkey (an assertion bound to the exact version).
 * Two ways: a CDP virtual authenticator for a browser page (`addVirtualAuthenticator`, then the page's own
 * "Add a passkey" on the workstation's approvals page), and a software authenticator for API specs
 * (`approvalPasskeyFor`, then `signedApproval` for each item).
 */

/** A platform authenticator with user verification, for the browser page. */
export async function addVirtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

/** Registers a passkey through the page's Add a passkey on the workstation's approvals page. */
export async function addPasskeyInPage(page: Page, workstationId: string, name = 'E2E key'): Promise<void> {
  await page.goto(`/workstations/${workstationId}/approvals`);
  await page.getByPlaceholder('For example: work laptop').fill(name);
  await page.getByTestId('add-passkey').click();
  await expect(page.getByTestId('passkey-added')).toBeVisible();
}

const RP_ID = new URL(BASE_URL).hostname;
const softKeys = new WeakMap<APIRequestContext, SoftAuthenticator>();

/** A software authenticator registered for the user of this API session, on one of their workstations. */
export async function approvalPasskeyFor(
  api: APIRequestContext,
  workstationId: string,
): Promise<SoftAuthenticator> {
  const have = softKeys.get(api);
  if (have) return have;
  const auth = new SoftAuthenticator(-7);
  const o = await api.post(`/api/workstations/${workstationId}/passkeys/options`, { data: {} });
  expect(o.ok(), await o.text()).toBe(true);
  const opts = (await o.json()) as { registrationToken: string; options: { challenge: string } };
  const r = await api.post(`/api/workstations/${workstationId}/passkeys`, {
    data: {
      name: 'E2E soft key',
      registrationToken: opts.registrationToken,
      response: auth.register({ challenge: opts.options.challenge, origin: BASE_URL, rpId: RP_ID }),
    },
  });
  expect(r.status(), await r.text()).toBe(201);
  softKeys.set(api, auth);
  return auth;
}

/** The server's challenge for a Desk item, signed: spread `passkey` into the approve body. */
export async function signedApproval(
  api: APIRequestContext,
  workstationId: string,
  itemId: string,
  release?: unknown,
) {
  const auth = await approvalPasskeyFor(api, workstationId);
  const c = await api.post(`/api/desk/${itemId}/passkey/challenge`, {
    data: release ? { release } : {},
  });
  expect(c.ok(), await c.text()).toBe(true);
  const ch = (await c.json()) as { challengeId: string; challenge: string };
  const a = auth.assert({ challenge: ch.challenge, origin: BASE_URL, rpId: RP_ID });
  return { passkey: { challengeId: ch.challengeId, ...a } };
}
