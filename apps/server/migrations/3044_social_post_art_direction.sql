-- The art-direction brief of a release post (projection of SocialPostSubmitted.artDirection). NULL: no brief.
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS art_direction jsonb;
