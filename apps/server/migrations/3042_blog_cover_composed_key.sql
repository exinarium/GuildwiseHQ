-- Finds the post whose current branded image has a given asset key (the public JPEG copy of the square answers only for
-- those). An index only: no data changes, safe on every replay.
CREATE INDEX IF NOT EXISTS blog_posts_cover_composed_key ON blog_posts ((cover_composed->>'assetKey'))
  WHERE cover_composed IS NOT NULL;
