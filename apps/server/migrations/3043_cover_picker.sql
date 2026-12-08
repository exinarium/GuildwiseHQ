-- The cover picker. blog_posts.cover_parked: the generated cover a post set aside when it switched to a stock cover
-- (projection of BlogPostStockCoverChosen), so it can be chosen again. video_posts.thumbnail_choice: the thumbnail
-- background the owner chose (projection of VideoThumbnailChosen). NULL on every older row: nothing changes for them.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS cover_parked jsonb;
ALTER TABLE video_posts ADD COLUMN IF NOT EXISTS thumbnail_choice jsonb;
