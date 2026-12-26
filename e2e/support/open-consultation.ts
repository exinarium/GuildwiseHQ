// Run with the server's tsx (`pnpm --filter @aom/server exec tsx <this file> '<json input>'`): opens a consultation through
// the server's own command, the one Ada's `consult` action and `aom consult ask` call. The e2e server's dispatcher then
// takes it from there (a consult shift on the paired runner). Prints one JSON line: the result, or `{ "error": ... }`.

import { createApp } from '../../apps/server/src/app.ts';
import { openConsultation } from '../../apps/server/src/commands/consultations.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import { withAppendTx } from '../../apps/server/src/db/tx.ts';
import { serverClock } from './server-clock.ts';

const input = JSON.parse(process.argv[2] ?? '{}');
const app = await createApp(loadConfig(), { background: false, clock: await serverClock() });
try {
  const r = await withAppendTx(app.ctx.pool, (tx) => openConsultation(app.ctx, tx, input));
  console.log(JSON.stringify(r));
} catch (err) {
  const e = err as { status?: number; code?: string; message?: string };
  console.log(
    JSON.stringify({ error: { status: e.status ?? null, code: e.code ?? null, message: e.message } }),
  );
} finally {
  await app.close();
}
