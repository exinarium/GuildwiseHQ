-- A bug card opened by a failing unit suite of the full run after a merge (origin 'post_merge_suite').
ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_origin_check;
ALTER TABLE cards ADD CONSTRAINT cards_origin_check
  CHECK (origin IN ('manual','intake','schedule','test_failure','full_suite','regression','interest',
                    'subworkflow','trigger','email','journey','post_merge_suite'));

-- Tests that always fail in a known environment: reported as known after a merge, never open or extend a bug card.
ALTER TABLE projects ADD COLUMN post_merge_known_failures jsonb NOT NULL DEFAULT '[]'::jsonb;

-- The bug card a post-merge run opened for one repository and suite, and the failing set recorded on it.
-- Projection of PostMergeSuiteBugOpened / PostMergeSuiteBugUpdated. No foreign keys (a rebuild truncates cards).
CREATE TABLE post_merge_suite_bugs (
  card_id     uuid PRIMARY KEY,
  project_id  uuid NOT NULL,
  repo_id     uuid NOT NULL,
  suite       text NOT NULL,
  suite_key   text NOT NULL,
  failing     jsonb NOT NULL DEFAULT '[]',
  seen        jsonb NOT NULL DEFAULT '[]',
  state       text NOT NULL CHECK (state IN ('failing','green')),
  last_run_id uuid,
  last_commit text,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX post_merge_suite_bugs_key ON post_merge_suite_bugs (project_id, repo_id, suite_key);
