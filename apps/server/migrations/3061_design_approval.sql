-- Design approval by another architect, then Ada (code v9): who has the design now and this episode's send-backs.
ALTER TABLE cards ADD COLUMN IF NOT EXISTS design_approval jsonb NULL;
