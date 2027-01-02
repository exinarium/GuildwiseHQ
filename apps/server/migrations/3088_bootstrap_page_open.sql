-- The setup page of a bootstrap job is open for a person (a heartbeat mark that runs out): the questions that setup waits
-- on raise no Home attention, badge or push for that person while it is open. View state only, not from events.
-- No foreign keys: the job and the user are rows of projection tables, which a rebuild empties, and a reference to them would
-- make the rebuild empty this table too (and its guard refuse every rebuild). A mark runs out after 45 seconds by itself,
-- so a mark for a job or user that no longer exists is harmless.
CREATE TABLE IF NOT EXISTS bootstrap_page_open (
  job_id     uuid NOT NULL,
  user_id    uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, user_id)
);

-- A push held back because the person had the setup page open: sent once the page closes if the item still waits.
CREATE TABLE IF NOT EXISTS bootstrap_push_quieted (
  desk_item_id uuid NOT NULL,
  user_id      uuid NOT NULL,
  job_id       uuid NOT NULL,
  quieted_at   timestamptz NOT NULL,
  PRIMARY KEY (desk_item_id, user_id)
);
