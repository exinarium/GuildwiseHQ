-- CI checks per repository: what the workstation observed in `<folder>/delivery/ci/<slug>.yml` of the project vault and what
-- the Owner approved (one sha256 per file). Projection tables, rebuilt from the `CiDefinition*` and `CiSecret*` events: no
-- foreign keys (a rebuild TRUNCATEs them).
CREATE TABLE IF NOT EXISTS ci_definitions (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  project_id       uuid NOT NULL,
  -- relative to delivery/: 'ci/acme__web.yml'
  path             text NOT NULL,
  repo_name        text NOT NULL,
  present          boolean NOT NULL DEFAULT false,
  observed_sha256  text,
  observed_commit  text,
  observed_at      timestamptz,
  parsed           jsonb,
  parse_error      text,
  lint             jsonb NOT NULL DEFAULT '[]',
  approved_sha256  text,
  approved_commit  text,
  approved_parsed  jsonb,
  approved_at      timestamptz,
  approved_by      uuid,
  status           text NOT NULL CHECK (status IN ('none','awaiting_approval','approved','changed','removed')),
  pending_command  uuid,
  pending_since    timestamptz,
  last_write_error text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);

-- The Owner let one CI job have one named secret. Names only: values stay on the workstation.
CREATE TABLE IF NOT EXISTS ci_secret_grants (
  project_id uuid NOT NULL,
  path       text NOT NULL,
  job        text NOT NULL,
  secret     text NOT NULL,
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, path, job, secret)
);
