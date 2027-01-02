-- The crew the owner approved on the project plan (ProjectCrewApproved): {roles:[{roleKey,count}], reusedAgentIds, hiredAgentIds}.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS approved_crew jsonb;
