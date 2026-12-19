-- Bind external OAuth states to the connector credential grant's identity_version at start time (P1-02)
ALTER TABLE plugin_oauth_states
  ADD COLUMN IF NOT EXISTS expected_grant_identity_version INTEGER NULL
    CHECK (expected_grant_identity_version IS NULL OR expected_grant_identity_version >= 0);
