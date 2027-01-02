-- An AI runtime install started from the app (`integration.install`) is an integration request like test and remove.
-- The record holds the kind, the state and a one-sentence reason: no secret exists on that path.
ALTER TABLE integration_requests DROP CONSTRAINT IF EXISTS integration_requests_op_check;
ALTER TABLE integration_requests
  ADD CONSTRAINT integration_requests_op_check CHECK (op IN ('connect','session','test','remove','install'));
