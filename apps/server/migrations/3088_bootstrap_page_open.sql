-- The setup page of a bootstrap job is open for a person (a heartbeat mark that runs out): the questions that setup waits
-- on raise no Home attention, badge or push for that person while it is open. View state only, not from events.
CREATE TABLE IF NOT EXISTS bootstrap_page_open (
  job_id     uuid NOT NULL REFERENCES bootstrap_jobs(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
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
