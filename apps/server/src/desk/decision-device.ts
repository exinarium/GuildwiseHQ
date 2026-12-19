import { AsyncLocalStorage } from 'node:async_hooks';
import type { DeskDecisionDevice } from '@aom/shared';
import { actingAgent } from '../eventstore/acting.ts';
import type { Interceptor } from '../eventstore/pg-event-store.ts';

/**
 * Where a person made a Desk decision, as a coarse class only. The web app sends a hint (`x-aom-device: phone` or
 * `computer`); anything else counts as a computer. The raw header, the user-agent and the address are never kept: only
 * the class reaches the event and the `desk_items` row. Paths that know better (a one-tap link, a passkey, the computer
 * itself) set the class explicitly.
 */
const store = new AsyncLocalStorage<{ device: DeskDecisionDevice }>();

export const DEVICE_HEADER = 'x-aom-device';

/** The coarse class of a request from its hint header: `phone` or `computer` (absent, unknown or garbage). */
export function deviceHint(headers: Record<string, string | string[] | undefined>): DeskDecisionDevice {
  const raw = headers[DEVICE_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === 'phone' ? 'phone' : 'computer';
}

/** Runs `fn` with the decision device set for everything it appends (an inner call wins). */
export function withDecisionDevice<T>(device: DeskDecisionDevice, fn: () => T): T {
  return store.run({ device }, fn);
}

/** The device of the current request or path, or undefined outside one (scheduler, runner gateway). */
export const currentDecisionDevice = (): DeskDecisionDevice | undefined => store.getStore()?.device;

/**
 * Stamps the current device on the Desk decisions a person makes: `DeskItemResolved` and `QuestionAnswered` with a user
 * actor and no device yet. A CEO action taken as the user is Ada's decision, not a device, and is left alone.
 */
export function createDecisionDeviceInterceptor(): Interceptor {
  return async (_tx, inputs) => {
    const device = currentDecisionDevice();
    if (!device || actingAgent()) return inputs;
    return inputs.map((input) => {
      const ev = input.event;
      if (ev.type === 'DeskItemResolved' && ev.payload.by.kind === 'user' && ev.payload.device === undefined)
        return { ...input, event: { ...ev, payload: { ...ev.payload, device } } };
      if (
        ev.type === 'QuestionAnswered' &&
        ev.payload.answeredBy.kind === 'user' &&
        ev.payload.device === undefined
      )
        return { ...input, event: { ...ev, payload: { ...ev.payload, device } } };
      return input;
    });
  };
}
