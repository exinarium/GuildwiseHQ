import assert from 'node:assert/strict';
import { test } from 'node:test';

const load = async (noDocker: boolean) => {
  if (noDocker) process.env.AOM_E2E_NO_DOCKER = '1';
  else delete process.env.AOM_E2E_NO_DOCKER;
  const m = (await import(`../playwright.config.ts?docker=${noDocker}`)) as {
    default: {
      projects: { name: string }[];
      metadata?: { excludedProjects?: { name: string; reason: string }[] };
    };
    DOCKER_PROJECTS: string[];
    LOCAL_APPROVAL_PROJECTS: string[];
  };
  return m;
};

test('the Docker and local-approval projects are present by default and left out, and named, with AOM_E2E_NO_DOCKER=1', async () => {
  const on = await load(false);
  const off = await load(true);
  const onNames = on.default.projects.map((p) => p.name);
  const offNames = off.default.projects.map((p) => p.name);
  const outside = [...on.DOCKER_PROJECTS, ...on.LOCAL_APPROVAL_PROJECTS];
  for (const n of outside) {
    assert.ok(onNames.includes(n), `${n} present by default`);
    assert.ok(!offNames.includes(n), `${n} left out`);
  }
  assert.deepEqual(
    off.default.metadata?.excludedProjects?.map((p) => p.name),
    outside,
  );
  const vault = off.default.metadata?.excludedProjects?.find((p) => p.name === 'storage-vault');
  assert.ok(
    vault?.reason.includes('the local approval settings are never written from an agent session'),
    'the storage-vault reason names the guard',
  );
  assert.deepEqual(
    offNames,
    onNames.filter((n) => !outside.includes(n)),
  );
});

test('the projects that need no intake data depend on auth; architect and phases stay on intake; timeout and retries are unchanged', async () => {
  const { default: config } = (await load(true)) as unknown as {
    default: { timeout?: number; retries?: number; projects: { name: string; dependencies?: string[] }[] };
  };
  const deps = (n: string) => config.projects.find((p) => p.name === n)?.dependencies;
  for (const n of ['hr', 'workability', 'sandbox', 'outbox', 'org-designer']) {
    assert.deepEqual(deps(n), ['auth'], `${n} depends on auth only`);
  }
  for (const n of ['architect', 'phases']) assert.deepEqual(deps(n), ['intake'], `${n} stays on intake`);
  assert.equal(config.timeout, 120_000);
  assert.equal(config.retries, 0);
});
