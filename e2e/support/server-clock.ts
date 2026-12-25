import type { Clock } from '../../apps/server/src/clock.ts';
import { createClock } from '../../apps/server/src/clock.ts';
import { BASE_URL } from './env.ts';

/**
 * The (test) server's clock. Between 22:00 and 08:30 UTC the global setup moves it ahead, so a helper process that
 * writes a time or a deadline from the machine clock writes one the server already sees as past. `advanceMs: 0` moves
 * nothing and returns the server's current time. Read it once per helper process.
 */
export async function serverTime(baseUrl: string = BASE_URL): Promise<{ now: Date; offsetMs: number }> {
  const r = await fetch(`${baseUrl}/api/test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ advanceMs: 0 }),
  });
  if (!r.ok) throw new Error(`POST /api/test/clock answered ${r.status}`);
  const body = (await r.json()) as { now: string; offsetMs: number };
  return { now: new Date(body.now), offsetMs: body.offsetMs };
}

/** The server's current time. */
export async function serverNow(baseUrl: string = BASE_URL): Promise<Date> {
  return (await serverTime(baseUrl)).now;
}

/** A clock with the server's offset, for `createApp(config, { clock })` in a helper process. */
export async function serverClock(baseUrl: string = BASE_URL): Promise<Clock> {
  const { offsetMs } = await serverTime(baseUrl);
  const clock = createClock();
  clock.setOffset(offsetMs);
  return clock;
}
