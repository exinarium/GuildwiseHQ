-- The profile the runner reported for a CEO owner turn before its first tool (GWP-729), additive.
-- reported_profile: 'full' or 'restricted'; NULL: no report in time (unknown, counts as full power).
ALTER TABLE ceo_turns ADD COLUMN IF NOT EXISTS reported_profile text;
