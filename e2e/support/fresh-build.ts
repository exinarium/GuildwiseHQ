import { ensureFreshBuild } from '../../scripts/build-stamp.mjs';
import { ROOT } from './env.ts';

/**
 * The stale-build guard of the global setups: every dist the harness starts from must exist and come from the commit
 * under test. A stale or missing dist is rebuilt; when that is not possible the run stops with one line (no stack).
 */
export function requireFreshBuild(): void {
  const build = ensureFreshBuild(ROOT);
  if (build.state === 'stop') {
    console.error(build.line);
    process.exit(1);
  }
  if (build.state === 'built') {
    console.log(`e2e build: rebuilt ${build.apps.join(', ')} in ${Math.round(build.ms / 1000)}s`);
  }
}
