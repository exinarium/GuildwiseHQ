-- Generated blog covers: three PNG sizes per content-hash key. OPERATIONAL (like blog_images): never in the event log,
-- not a projection table, no foreign key, untouched by a projection rebuild.
CREATE TABLE IF NOT EXISTS blog_cover_assets (
  asset_key  text NOT NULL CHECK (asset_key ~ '^[0-9a-f]{64}$'),
  size       text NOT NULL CHECK (size IN ('1200x630', '1080x1080', '1280x720')),
  bytes      integer NOT NULL,
  sha256     text NOT NULL,
  data       bytea NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (asset_key, size)
);
