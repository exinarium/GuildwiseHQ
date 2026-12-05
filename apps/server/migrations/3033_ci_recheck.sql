-- An environment deployed on request that holds a working-branch tip for the CI gate: a later merge re-checks the new tip.
ALTER TABLE deploy_trigger_queue DROP CONSTRAINT IF EXISTS deploy_trigger_queue_trigger_check;
ALTER TABLE deploy_trigger_queue ADD CONSTRAINT deploy_trigger_queue_trigger_check
  CHECK (trigger IN ('after_merge','phase_done','ci_recheck'));
