-- 1. Mở rộng schedules theo đúng chuẩn nghiêm ngặt của 0038, CHỈ thêm 'digest' (H-03)
ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_kind_check;
ALTER TABLE schedules ADD CONSTRAINT schedules_kind_check
  CHECK (kind IN (
    'plan',
    'digest',
    'sheets_digest', 'calendar_digest', 'github_digest', 'telegram_digest',
    'slack_digest', 'trello_digest', 'notion_digest', 'myjira_digest'
  ));

ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_kind_digest_check;
ALTER TABLE schedules ADD CONSTRAINT schedules_kind_digest_check CHECK (
  (kind = 'plan' AND digest_config IS NULL AND digest_config_hash IS NULL AND digest_approved_at IS NULL)
  OR (
    kind IN (
      'digest',
      'sheets_digest', 'calendar_digest', 'github_digest', 'telegram_digest',
      'slack_digest', 'trello_digest', 'notion_digest', 'myjira_digest'
    )
    AND digest_config IS NOT NULL
    AND jsonb_typeof(digest_config) = 'object'
    AND digest_config_hash IS NOT NULL
    AND digest_config_hash ~ '^[0-9a-f]{64}$'
    AND digest_approved_at IS NOT NULL
  )
);

-- 2. Bảng định nghĩa External Connector (MCP & OpenAPI) — metadata không chứa secret
CREATE TABLE IF NOT EXISTS external_connectors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('organization', 'personal')),
  workspace_id UUID NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id UUID NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_-]{1,31}$'),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '',
  driver_type TEXT NOT NULL CHECK (driver_type IN ('mcp_http', 'openapi_rest')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error')),
  endpoint_url TEXT NULL,
  base_url TEXT NULL,
  endpoint_origin TEXT NOT NULL CHECK (length(trim(endpoint_origin)) > 0),
  auth_type TEXT NOT NULL CHECK (auth_type IN ('none', 'api_key', 'bearer', 'basic', 'oauth2_pkce')),
  auth_ownership TEXT NOT NULL DEFAULT 'shared' CHECK (auth_ownership IN ('shared', 'per_member')),
  auth_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  auth_config_hash TEXT NOT NULL CHECK (auth_config_hash ~ '^[0-9a-f]{64}$'),
  auth_config_version INTEGER NOT NULL DEFAULT 1 CHECK (auth_config_version >= 1),
  keywords TEXT[] NOT NULL DEFAULT '{}',
  spec_sha256 TEXT NULL,
  raw_spec_json JSONB NULL,
  policy_version INTEGER NOT NULL DEFAULT 1,
  last_synced_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (owner_type = 'organization' AND workspace_id IS NOT NULL AND owner_user_id IS NULL)
    OR (owner_type = 'personal' AND owner_user_id IS NOT NULL AND workspace_id IS NULL AND auth_ownership = 'shared')
  ),
  CHECK (
    (driver_type = 'mcp_http' AND endpoint_url IS NOT NULL)
    OR (driver_type = 'openapi_rest' AND base_url IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_ext_connectors_org_slug
  ON external_connectors (workspace_id, slug) WHERE owner_type = 'organization';
CREATE UNIQUE INDEX IF NOT EXISTS ux_ext_connectors_personal_slug
  ON external_connectors (owner_user_id, slug) WHERE owner_type = 'personal';
CREATE INDEX IF NOT EXISTS ix_ext_connectors_org_status
  ON external_connectors (workspace_id, status) WHERE owner_type = 'organization';
CREATE INDEX IF NOT EXISTS ix_ext_connectors_personal_status
  ON external_connectors (owner_user_id, status) WHERE owner_type = 'personal';

-- 3. Bảng OAuth state riêng cho Generic Plugin & External Connectors (RFC 9700 §4.4.2 — H-04)
CREATE TABLE IF NOT EXISTS plugin_oauth_states (
  state_hash TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL CHECK (plugin_id ~ '^[a-z0-9:_-]{1,64}$'),
  connector_id UUID NULL REFERENCES external_connectors(id) ON DELETE CASCADE,
  workspace_mode TEXT NOT NULL CHECK (workspace_mode IN ('personal', 'organization')),
  workspace_id UUID NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  browser_binding_hash TEXT NOT NULL,
  issuer_verification_mode TEXT NOT NULL CHECK (issuer_verification_mode IN ('rfc9207_iss', 'dedicated_redirect_uri')),
  expected_issuer TEXT NOT NULL CHECK (length(trim(expected_issuer)) > 0),
  redirect_uri TEXT NOT NULL CHECK (length(trim(redirect_uri)) > 0),
  auth_config_hash TEXT NOT NULL CHECK (auth_config_hash ~ '^[0-9a-f]{64}$'),
  auth_config_version INTEGER NOT NULL CHECK (auth_config_version >= 1),
  return_to TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT plugin_oauth_states_owner_check CHECK (
    (plugin_id = 'external') = (connector_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ix_plugin_oauth_states_expires ON plugin_oauth_states (expires_at);
CREATE INDEX IF NOT EXISTS ix_plugin_oauth_states_user ON plugin_oauth_states (user_id);

-- 4. Bảng chính sách từng Tool + Anti-Rug-Pull CHECK an toàn với NULL (H-02)
CREATE TABLE IF NOT EXISTS external_connector_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_id UUID NOT NULL REFERENCES external_connectors(id) ON DELETE CASCADE,
  tool_key TEXT NOT NULL CHECK (tool_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  full_tool_name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  input_schema JSONB NOT NULL,
  output_schema JSONB NOT NULL,
  transport_spec JSONB NOT NULL,
  server_hints JSONB NOT NULL DEFAULT '{}'::jsonb,
  definition_hash TEXT NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  approved_definition_hash TEXT NULL CHECK (approved_definition_hash IS NULL OR approved_definition_hash ~ '^[0-9a-f]{64}$'),
  policy_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (policy_status IN ('pending_review', 'enabled', 'disabled', 'needs_reapproval')),
  side_effect TEXT NOT NULL DEFAULT 'write' CHECK (side_effect IN ('read', 'write')),
  risk_level TEXT NOT NULL DEFAULT 'high' CHECK (risk_level IN ('low', 'medium', 'high')),
  allow_post_read BOOLEAN NOT NULL DEFAULT false,
  param_allowlists JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by UUID NULL REFERENCES users(id),
  approved_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (connector_id, tool_key),
  CHECK (
    policy_status <> 'enabled'
    OR (
      approved_definition_hash IS NOT NULL
      AND approved_definition_hash = definition_hash
      AND approved_by IS NOT NULL
      AND approved_at IS NOT NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS ix_ext_tools_connector_status
  ON external_connector_tools (connector_id, policy_status);

-- 5. Bảng lưu 100% secret gắn chặt Endpoint Origin & Auth Config Hash (C-03) + DB-Lease
CREATE TABLE IF NOT EXISTS external_connector_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_id UUID NOT NULL REFERENCES external_connectors(id) ON DELETE CASCADE,
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('client_secret', 'shared_secret', 'member_grant')),
  user_id UUID NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'reconnect_required')),
  identity_version INTEGER NOT NULL DEFAULT 1 CHECK (identity_version >= 1),
  bound_endpoint_origin TEXT NOT NULL,
  bound_auth_config_hash TEXT NOT NULL CHECK (bound_auth_config_hash ~ '^[0-9a-f]{64}$'),
  encrypted_secret TEXT NULL, -- NULL khi đã bị xóa/thu hồi ở trạng thái revoked/reconnect_required
  token_expires_at TIMESTAMPTZ NULL,
  refresh_state TEXT NOT NULL DEFAULT 'idle' CHECK (refresh_state IN ('idle', 'refreshing')),
  refresh_attempt_id UUID NULL,
  refresh_lease_expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (credential_kind IN ('client_secret', 'shared_secret') AND user_id IS NULL)
    OR (credential_kind = 'member_grant' AND user_id IS NOT NULL)
  ),
  CHECK ((status = 'active') = (encrypted_secret IS NOT NULL)),
  CHECK (
    (refresh_state = 'idle' AND refresh_attempt_id IS NULL AND refresh_lease_expires_at IS NULL)
    OR (refresh_state = 'refreshing' AND status = 'active'
        AND refresh_attempt_id IS NOT NULL AND refresh_lease_expires_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_ext_creds_connector_kind
  ON external_connector_credentials (connector_id, credential_kind)
  WHERE user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_ext_creds_connector_member
  ON external_connector_credentials (connector_id, user_id)
  WHERE credential_kind = 'member_grant';

-- 6. Bảng DB-Lease bổ sung cho native service_credentials (Giai đoạn 4, không sửa bảng cũ)
CREATE TABLE IF NOT EXISTS credential_refresh_leases (
  credential_id UUID PRIMARY KEY REFERENCES service_credentials(id) ON DELETE CASCADE,
  refresh_state TEXT NOT NULL DEFAULT 'idle' CHECK (refresh_state IN ('idle', 'refreshing')),
  refresh_attempt_id UUID NULL,
  refresh_lease_expires_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Bảng Audit Log hành động quản trị, vô hiệu hóa grant & phát hiện rug-pull
CREATE TABLE IF NOT EXISTS external_connector_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_id UUID NULL REFERENCES external_connectors(id) ON DELETE SET NULL,
  actor_user_id UUID NOT NULL REFERENCES users(id),
  action TEXT NOT NULL, -- 'created' | 'synced' | 'tool_approved' | 'tool_disabled' | 'rug_pull_detected' | 'credentials_invalidated_on_config_change' | 'deleted'
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_ext_audit_connector_time
  ON external_connector_audit_log (connector_id, created_at DESC);
