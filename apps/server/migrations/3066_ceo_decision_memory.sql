-- Ada's own operator decisions as memories (kind 'decision'), and the link from a correction to the decision it corrects.
ALTER TABLE ceo_memories
  ADD COLUMN IF NOT EXISTS action_id         uuid,
  ADD COLUMN IF NOT EXISTS subject_kind      text,
  ADD COLUMN IF NOT EXISTS subject_id        text,
  ADD COLUMN IF NOT EXISTS situation         text,
  ADD COLUMN IF NOT EXISTS refs              text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS involvement_level text,
  ADD COLUMN IF NOT EXISTS about_memory_id   uuid;

CREATE INDEX IF NOT EXISTS ceo_memories_decision_time ON ceo_memories (org_id, created_at DESC) WHERE kind = 'decision';
CREATE INDEX IF NOT EXISTS ceo_memories_decision_subject ON ceo_memories (org_id, subject_kind, subject_id) WHERE kind = 'decision';
CREATE INDEX IF NOT EXISTS ceo_memories_decision_situation ON ceo_memories (org_id, situation) WHERE kind = 'decision';
CREATE INDEX IF NOT EXISTS ceo_memories_action ON ceo_memories (action_id) WHERE action_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_memories_about ON ceo_memories (about_memory_id) WHERE about_memory_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ceo_memories_refs ON ceo_memories USING gin (refs) WHERE kind = 'decision';
