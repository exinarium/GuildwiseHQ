-- "Check again" on Settings: the id of the last request and the id the computer's report answered. Operational data,
-- no secret. A NULL request id: the runner does not echo ids, and any later report answers the request.
ALTER TABLE workstations
  ADD COLUMN IF NOT EXISTS preflight_request_id uuid,
  ADD COLUMN IF NOT EXISTS preflight_answered_id uuid;
