import { offlineEnv } from '../checks/offline-env.ts';
import { TEST_ROOT_ENV } from './sandbox.ts';

/**
 * The environment of a check launch (a handoff check, the after-merge run, a merge-check suite): the launcher's base
 * environment (already scrubbed of credentials), the offline package-manager variables, the caller's extras, no colour,
 * and the run's test id and private test root. Pure: the same input gives the same output for both launchers.
 */
export function checkEnv(o: {
  base: Record<string, string>;
  realHome?: string;
  extra?: Record<string, string>;
  runId?: string;
  /** The test root as the command sees it (`AOM_TEST_TMP`); absent: the variable is removed. */
  testRoot?: string;
  exists?: (p: string) => boolean;
}): Record<string, string> {
  const env: Record<string, string> = { ...o.base };
  Object.assign(env, offlineEnv(o.realHome, o.exists), o.extra ?? {});
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  if (o.runId) env.AOM_TEST_RUN_ID = o.runId;
  if (o.testRoot) env[TEST_ROOT_ENV] = o.testRoot;
  else delete env[TEST_ROOT_ENV];
  return env;
}
