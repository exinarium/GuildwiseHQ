-- Tool manager (trusted list and Desk requests): the organization's tool policy and what each computer reports as
-- installed. OPERATIONAL tables, not projections: untouched by a projection rebuild. The server only stores the policy,
-- the Desk items and the facts a runner reports (tool id, label, version, project ids); it never installs anything and
-- never stores a URL, a path or a sign-in.
ALTER TABLE desk_items DROP CONSTRAINT IF EXISTS desk_items_kind_check;
ALTER TABLE desk_items ADD CONSTRAINT desk_items_kind_check
  CHECK (kind IN ('question','approval','escalation','alert','rating','tool'));

CREATE TABLE IF NOT EXISTS org_tool_policy (
  org_id     uuid PRIMARY KEY,
  policy     text NOT NULL CHECK (policy IN ('trusted','ask','never')),
  changed_by uuid,
  changed_at timestamptz NOT NULL
);

-- A snapshot per computer, replaced by every `tools.report`.
CREATE TABLE IF NOT EXISTS workstation_tools (
  workstation_id  uuid NOT NULL,
  tool_id         text NOT NULL,
  version         text NOT NULL,
  label           text NOT NULL,
  source          text NOT NULL CHECK (source IN ('trusted','approved','found')),
  project_ids     uuid[] NOT NULL DEFAULT '{}',
  state           text NOT NULL CHECK (state IN ('installed','installing','failed')),
  failure_code    text,
  failure_percent integer,
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (workstation_id, tool_id, version)
);
