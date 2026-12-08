-- The branded (composed) image of a post. Written only by BlogPostCoverComposed; NULL for every post before it existed.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS cover_composed jsonb;
