-- The runner build (first 8 hex of its tgz sha256) and when it was packaged (epoch ms), from hello.build.
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS runner_build text;
ALTER TABLE workstations ADD COLUMN IF NOT EXISTS runner_build_stamp bigint;
