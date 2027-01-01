-- Who opened the form submission that started a journey run (projection of FormSubmissionOpened). Ids, action and
-- outcome only: never an answer, a file name or a path. No foreign keys to other projections (a rebuild truncates them).
CREATE TABLE IF NOT EXISTS form_submission_openings (
  event_seq     bigint PRIMARY KEY,
  org_id        uuid NOT NULL,
  instance_id   uuid NOT NULL,
  submission_id uuid NOT NULL,
  actor_kind    text NOT NULL,
  actor_id      text NOT NULL,
  shift_id      uuid NULL,
  wait_id       uuid NULL,
  action        text NOT NULL,
  outcome       text NOT NULL,
  file_id       text NULL,
  field_id      text NULL,
  at            timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS form_submission_openings_instance ON form_submission_openings (instance_id, at DESC);

-- Whether the runner holding a storage connection has the upload scanner on (operational): off | on | unreachable.
ALTER TABLE storage_connection_health ADD COLUMN IF NOT EXISTS scan_state text NULL;
