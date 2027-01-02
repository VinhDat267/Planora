-- Monotonic per-(service, user_id) grant lifecycle epoch for native OAuth plugins.
-- Tracks disconnects, first-time connections, and grant replacements even when no
-- service_credentials row currently exists. Refresh does NOT increment version.
CREATE TABLE IF NOT EXISTS native_grant_epochs (
  service TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (service, user_id)
);
