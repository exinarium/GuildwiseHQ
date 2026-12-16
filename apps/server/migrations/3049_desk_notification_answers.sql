-- Answers given from a notification button (routine Desk items), held for the 30-second undo window before they are
-- applied, and the per-person "Answer from notifications" switch. Operational tables like the push tables: no foreign
-- keys to projection tables, so they survive a projection rebuild. The audit record is the DeskNotificationActionTaken
-- event; settled rows are swept after 30 days.
CREATE TABLE IF NOT EXISTS desk_pending_answers (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  desk_item_id     uuid NOT NULL,
  user_id          uuid NOT NULL,
  token_id         uuid NOT NULL UNIQUE,
  action           text NOT NULL,
  answer_label     text NOT NULL,
  subscription_id  uuid,
  device_label     text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL,
  deadline         timestamptz NOT NULL,
  state            text NOT NULL CHECK (state IN ('pending','undone','delivered','failed')),
  settled_at       timestamptz,
  reason           text,
  attempts         integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS desk_pending_answers_one_open ON desk_pending_answers (desk_item_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS desk_pending_answers_due ON desk_pending_answers (deadline) WHERE state = 'pending';

-- No row = the default: on once the person has added a phone.
CREATE TABLE IF NOT EXISTS push_answer_settings (
  user_id     uuid PRIMARY KEY,
  enabled     boolean NOT NULL,
  updated_at  timestamptz NOT NULL
);
