-- Consultations in the organization audit log: search, the ledger link of a shared outcome and the daily report mark.

-- Provenance of a ledger entry written from a consultation outcome (one entry per consultation and project).
ALTER TABLE ledger_entries ADD COLUMN source_consultation_id uuid REFERENCES consultations(id) ON DELETE SET NULL;
CREATE INDEX ledger_entries_consultation ON ledger_entries (source_consultation_id)
  WHERE source_consultation_id IS NOT NULL;
CREATE UNIQUE INDEX ledger_entries_consultation_project
  ON ledger_entries (source_consultation_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE source_consultation_id IS NOT NULL;

-- The daily report that listed the consultation (null: not reported yet); whether its end was flagged shared.
ALTER TABLE consultations ADD COLUMN reported_in uuid, ADD COLUMN shared boolean NOT NULL DEFAULT false;
CREATE INDEX consultations_unreported ON consultations (org_id, ended_at)
  WHERE reported_in IS NULL AND ended_at IS NOT NULL;
CREATE INDEX consultations_org_opened ON consultations (org_id, opened_at DESC, id DESC);
CREATE INDEX consultations_asker_agent ON consultations (asker_agent_id);
CREATE INDEX consultation_answerers_agent ON consultation_answerers (agent_id);

-- Full-text search: the question and every turn are consultation_turns.parts; the consensus or close text is end_detail.
ALTER TABLE consultation_turns ADD COLUMN search tsvector GENERATED ALWAYS AS
  (jsonb_to_tsvector('english', jsonb_path_query_array(parts, '$[*].text'), '["string"]')) STORED;
CREATE INDEX consultation_turns_search ON consultation_turns USING GIN (search);
ALTER TABLE consultations ADD COLUMN search tsvector GENERATED ALWAYS AS
  (to_tsvector('english', coalesce(end_detail, ''))) STORED;
CREATE INDEX consultations_search ON consultations USING GIN (search);
