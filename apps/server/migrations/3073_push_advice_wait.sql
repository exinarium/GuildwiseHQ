-- A decision push waits briefly for the CEO's advice, so one notification carries it. No foreign key to desk_items (like
-- push_held): a projection rebuild leaves it alone, and a row whose item is gone is released and finds nothing to push.
CREATE TABLE IF NOT EXISTS push_advice_wait (
  desk_item_id  uuid PRIMARY KEY,
  org_id        uuid NOT NULL,
  -- 'decision' (a Desk decision push) or 'approval' (a card approval push; `data` holds the request)
  kind          text NOT NULL DEFAULT 'decision',
  -- the push state it would have had ('open', or the approval's sha or item id)
  state         text NOT NULL,
  actor_user_id uuid,
  data          jsonb,
  until_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS push_advice_wait_due ON push_advice_wait (until_at);
