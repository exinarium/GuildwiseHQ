// Run with the server's tsx (`pnpm --filter @aom/server exec tsx <this file> <events.json>`): appends domain events
// through the server's own event store (schema defaults, projections and the append hooks such as Desk routing), the
// way the server itself raises them. For Desk items that no browser action or mock agent raises in a spec (a question
// asked by an agent on a card, an approval). The file holds an array of { streamId, event: { type, payload }, actor,
// scope }. The app runs on the server's test clock, so the events and the Desk items made from them carry the server's
// time.

import { readFileSync } from 'node:fs';
import { createApp } from '../../apps/server/src/app.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import type { AppendInput } from '../../apps/server/src/eventstore/types.ts';
import { type DomainEvent, DomainEventSchema } from '../../packages/shared/src/index.ts';
import { serverClock } from './server-clock.ts';

type RawInput = Omit<AppendInput, 'event'> & { event: { type: string; payload: Record<string, unknown> } };

const file = process.argv[2];
if (!file) throw new Error('usage: append-events.ts <events.json>');
const inputs = JSON.parse(readFileSync(file, 'utf8')) as RawInput[];
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
try {
  const stored = await app.ctx.store.append(
    inputs.map((i) => ({ ...i, event: DomainEventSchema.parse(i.event) as DomainEvent })),
  );
  console.log(JSON.stringify({ appended: stored.length }));
} finally {
  await app.close();
}
