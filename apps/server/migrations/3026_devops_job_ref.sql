-- p3 card 4: the job a CEO DevOps request runs (its own id, or the earlier request's job with `aom ceo devops --again`).
-- Set for origin = 'ceo' only; the brief carries it as `devops.jobRef` so the runner's remembered yes survives rewording.
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS job_ref uuid;
