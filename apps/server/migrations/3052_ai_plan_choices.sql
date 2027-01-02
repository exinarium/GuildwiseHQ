-- The AI plan the owner of a computer chose for an account whose plan the computer cannot read. Keys "{scope}|{account}",
-- values plan ids. Only a plan id: never a sign-in, token or key.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS ai_plan_choices jsonb NOT NULL DEFAULT '{}'::jsonb;
