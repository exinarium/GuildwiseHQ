-- The art-direction brief of a video draft's thumbnail (projection of VideoPostSubmitted.thumbnail). NULL: no brief.
ALTER TABLE video_posts ADD COLUMN IF NOT EXISTS thumbnail_brief jsonb;
