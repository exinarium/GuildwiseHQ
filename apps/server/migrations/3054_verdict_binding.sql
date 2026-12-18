-- The commits the review approval and the test pass were given for: a verdict counts only while the card branch is at
-- that commit (or moved by changes the verdict carries over).
ALTER TABLE cards ADD COLUMN IF NOT EXISTS reviewed_sha text;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS tested_sha text;
-- The head the passing test shift reported (the tester's own spec commits included): a test pass carries over to
-- exactly that commit when the next shift finds only test and document changes there.
ALTER TABLE cards ADD COLUMN IF NOT EXISTS tested_head_sha text;
