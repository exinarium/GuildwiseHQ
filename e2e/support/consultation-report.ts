// Run with the server's tsx (`pnpm --filter @aom/server exec tsx <this file> '<json input>'`): the "Team consultations"
// section of the owner's report, built by the server's own code. Input: { orgId }. Prints one JSON line:
// { entries, more, lines } or `{ "error": ... }`.

import { createApp } from '../../apps/server/src/app.ts';
import {
  consultationReportLines,
  unreportedConsultations,
} from '../../apps/server/src/ceo/consultation-report.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import { serverClock } from './server-clock.ts';

const input = JSON.parse(process.argv[2] ?? '{}');
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
try {
  const { entries, more } = await unreportedConsultations(app.ctx.pool, input.orgId, 100);
  console.log(JSON.stringify({ entries, more, lines: consultationReportLines(entries, more) }));
} catch (err) {
  console.log(JSON.stringify({ error: { message: (err as Error).message } }));
} finally {
  await app.close();
}
