import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATABASE_URL, E2E_DIR, ROOT } from './env.ts';

/** Appends events through the server's own event store (support/append-events.ts), the way the server raises them. */
export function appendEvents(inputs: unknown[], label = 'events'): void {
  const file = join(E2E_DIR, `${label}-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(inputs));
  execFileSync(
    'pnpm',
    ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/append-events.ts`, file],
    {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
      stdio: 'pipe',
    },
  );
}
