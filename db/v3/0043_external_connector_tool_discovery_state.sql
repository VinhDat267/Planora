-- 1. Tách trạng thái discovery khỏi policy_status do admin cấu hình (P2-01)
-- Tool đã biến mất khỏi lần sync gần nhất không thể được duyệt bật lại cho đến khi discovery xác nhận lại.
ALTER TABLE external_connector_tools
  ADD COLUMN IF NOT EXISTS discovery_status TEXT NOT NULL DEFAULT 'present';

ALTER TABLE external_connector_tools
  DROP CONSTRAINT IF EXISTS external_connector_tools_discovery_status_check;

ALTER TABLE external_connector_tools
  ADD CONSTRAINT external_connector_tools_discovery_status_check
  CHECK (discovery_status IN ('present', 'disappeared'));

ALTER TABLE external_connector_tools
  DROP CONSTRAINT IF EXISTS external_connector_tools_enabled_requires_present_check;

ALTER TABLE external_connector_tools
  ADD CONSTRAINT external_connector_tools_enabled_requires_present_check
  CHECK (policy_status <> 'enabled' OR discovery_status = 'present');

-- 2. Partial index phục vụ truy vấn lịch sử audit theo owner sau khi connector bị xóa (P2-02)
CREATE INDEX IF NOT EXISTS ix_ext_audit_org_owner_time
  ON external_connector_audit_log ((details->>'workspaceId'), created_at DESC)
  WHERE details->>'ownerType' = 'organization';

CREATE INDEX IF NOT EXISTS ix_ext_audit_personal_owner_time
  ON external_connector_audit_log ((details->>'ownerUserId'), created_at DESC)
  WHERE details->>'ownerType' = 'personal';
