import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { apiClient } from '../../services/api-client';
import { authStorage } from '../../services/auth-storage';
import {
  pluginOAuthConnectionNotice,
  redirectToExternalOAuth,
} from '../../services/plugin-oauth-connection';
import { userErrorMessage } from '../../services/user-error';
import type {
  ConnectorSummary,
  ExternalConnectorAuditLogDto,
  ExternalConnectorAuthOwnership,
  ExternalConnectorAuthType,
  ExternalConnectorDetailResponse,
  ExternalConnectorDriverType,
  ExternalConnectorToolDto,
  ExternalCredentialMetadataDto,
  ExternalOAuthIssuerVerificationMode,
  ExternalOAuthPublicMeta,
  ExternalOAuthTokenAuthMethod,
  ExternalParamAllowlists,
  ExternalToolRiskLevel,
  ExternalToolSideEffect,
  UpdateExternalConnectorRequest,
} from '../../types';
import './ExternalConnectors.css';

export interface ExternalConnectorsProps {
  workspaceId: string;
  canManageShared: boolean;
}

type WizardStep = 1 | 2 | 3;

interface Step1FormState {
  driverType: ExternalConnectorDriverType;
  slug: string;
  displayName: string;
  description: string;
  targetUrl: string;
  authType: ExternalConnectorAuthType;
  authOwnership: ExternalConnectorAuthOwnership;
  apiKeyPlacement: 'header' | 'query';
  headerName: string;
  paramName: string;
  prefix: string;
  basicUsername: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  scopesText: string;
  issuerVerificationMode: ExternalOAuthIssuerVerificationMode;
  expectedIssuer: string;
  tokenEndpointAuthMethod: ExternalOAuthTokenAuthMethod;
  rotatingRefreshTokens: boolean;
  keywordsText: string;
  initialSecret: string;
}

interface ToolPolicyDraft {
  sideEffect: ExternalToolSideEffect;
  riskLevel: ExternalToolRiskLevel;
  allowPostRead: boolean;
  allowlistText: string;
  allowlistError: string;
}

const SLUG_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const QUERY_PARAM_RE = /^[^\s\u0000=&#?]+$/;
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'cookie',
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const SECRET_QUERY_KEY_NAMES = new Set([
  'key',
  'apikey',
  'xapikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'auth',
  'authorization',
  'secret',
  'secretkey',
  'privatekey',
  'password',
  'passwd',
  'pwd',
  'signature',
  'sig',
  'bearer',
  'clientsecret',
  'sessiontoken',
  'oauthtoken',
]);

const SECRET_QUERY_SUFFIX_RE =
  /(?:secret|token|password|passwd|pwd|apikey|key|signature|sig|auth|cookie)$/;

const ERROR_CODE_MESSAGES: Record<string, string> = {
  EXTERNAL_CONNECTORS_DISABLED:
    'Tính năng kết nối mở rộng (MCP & OpenAPI) hiện đang tắt trên máy chủ.',
  WORKSPACE_HEADER_REQUIRED:
    'Thiếu thông tin không gian làm việc. Hãy chọn lại không gian và thử lại.',
  INVALID_WORKSPACE_ID:
    'Mã không gian làm việc không hợp lệ. Hãy chọn lại không gian và thử lại.',
  WORKSPACE_ACCESS_DENIED:
    'Bạn không có quyền truy cập không gian làm việc này.',
  WORKSPACE_MEMBER_PENDING:
    'Tư cách thành viên trong tổ chức đang chờ quản trị viên duyệt.',
  WORKSPACE_MEMBER_DISABLED:
    'Tư cách thành viên của bạn trong tổ chức đã bị vô hiệu hóa.',
  ORG_ADMIN_REQUIRED:
    'Chỉ quản trị viên tổ chức mới có quyền quản lý kết nối, chính sách hoặc khoá dùng chung.',
  CONNECTOR_FORBIDDEN:
    'Bạn không có quyền thực hiện thao tác trên kết nối mở rộng này.',
  CONNECTOR_NOT_FOUND:
    'Không tìm thấy kết nối mở rộng. Kết nối có thể đã bị xoá.',
  TOOL_NOT_FOUND: 'Không tìm thấy công cụ trong kết nối này.',
  TOOL_NOT_DISCOVERED:
    'Công cụ không còn tồn tại trong lần đồng bộ gần nhất nên không thể duyệt.',
  DUPLICATE_CONNECTOR_SLUG:
    'Mã định danh (slug) này đã tồn tại trong không gian làm việc.',
  INVALID_CONNECTOR_SLUG:
    'Mã định danh (slug) phải bắt đầu bằng chữ thường và chỉ gồm a-z, 0-9, "-", "_" (2–32 ký tự).',
  RESERVED_CONNECTOR_SLUG:
    'Mã định danh (slug) trùng với tên hệ thống hoặc dịch vụ có sẵn. Hãy chọn tên khác.',
  INVALID_DISPLAY_NAME: 'Tên hiển thị phải dài từ 1 đến 80 ký tự.',
  INVALID_DRIVER_TYPE: 'Loại kết nối mở rộng không hợp lệ.',
  INVALID_STATUS: 'Trạng thái kết nối không hợp lệ.',
  INVALID_CONNECTOR_URL:
    'URL đích không hợp lệ với loại kết nối đã chọn.',
  CONNECTOR_URL_SECRET_FORBIDDEN:
    'URL không được chứa thông tin đăng nhập, tham số bí mật hoặc query string (đối với OpenAPI).',
  EGRESS_BLOCKED:
    'Địa chỉ đích bị chặn bởi chính sách an toàn mạng (chỉ cho phép địa chỉ công khai hợp lệ hoặc chính sách sandbox).',
  OAUTH2_NOT_ENABLED_IN_PHASE_3:
    'Xác thực OAuth 2.0 (PKCE) sẽ ra mắt ở Giai đoạn 4. Hiện tại hãy dùng Không xác thực, API Key, Bearer hoặc Basic.',
  UNSUPPORTED_AUTH_TYPE:
    'Kiểu xác thực không được hỗ trợ trong giai đoạn hiện tại.',
  INVALID_AUTH_CONFIG:
    'Cấu hình xác thực (header, tiền tố hoặc tham số query) không hợp lệ.',
  FORBIDDEN_AUTH_HEADER:
    'Tên header xác thực nằm trong danh sách bị cấm vì lý do bảo mật.',
  INVALID_SECRET_PAYLOAD:
    'Thông tin khoá bí mật không hợp lệ hoặc bị bỏ trống.',
  MISSING_EXTERNAL_CREDENTIAL:
    'Chưa có khoá xác thực hoạt động cho kết nối này. Hãy nhập khoá trước khi đồng bộ.',
  INVALID_EXTERNAL_CREDENTIAL:
    'Khoá xác thực chứa ký tự không hợp lệ hoặc bị bỏ trống.',
  INVALID_BASIC_USERNAME:
    'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).',
  CREDENTIAL_KIND_MISMATCH:
    'Loại khoá xác thực không khớp với chế độ sở hữu của kết nối.',
  MEMBER_GRANT_NOT_APPLICABLE:
    'Kết nối này không sử dụng chế độ khoá riêng cho từng thành viên.',
  PERSONAL_PER_MEMBER_FORBIDDEN:
    'Không gian cá nhân chỉ hỗ trợ chế độ khoá dùng chung.',
  CONNECTOR_NOT_ACTIVE:
    'Kết nối đang tạm dừng hoặc lỗi; hãy chuyển sang Hoạt động trước khi lưu khoá.',
  AUTH_NOT_CONFIGURED:
    'Kết nối đang dùng chế độ không xác thực nên không nhận khoá bí mật.',
  CONNECTOR_CONFIG_CHANGED:
    'Cấu hình đích hoặc xác thực đã thay đổi trước khi lưu khoá. Dữ liệu mới nhất đã được tải lại.',
  CONNECTOR_SYNC_STALE:
    'Cấu hình kết nối đã thay đổi trong lúc đồng bộ. Hãy tải lại và đồng bộ lại.',
  POLICY_VERSION_CONFLICT:
    'Chính sách công cụ vừa được cập nhật hoặc định nghĩa công cụ đã đổi. Hệ thống đang đồng bộ lại trạng thái mới nhất.',
  POLICY_DOWNGRADE_FORBIDDEN:
    'Không được phép chuyển thao tác PUT, PATCH hoặc DELETE sang chế độ Đọc.',
  POST_READ_APPROVAL_REQUIRED:
    'Thao tác POST cần tích xác nhận cho phép coi là Đọc trước khi duyệt ở chế độ Đọc.',
  INVALID_PARAM_ALLOWLISTS:
    'Cấu hình giới hạn tham số (paramAllowlists) không đúng định dạng.',
  CONNECTOR_QUOTA_EXCEEDED:
    'Đã đạt giới hạn số lượng kết nối mở rộng tối đa trong không gian này.',
  TOOL_DISCOVERY_LIMIT_EXCEEDED:
    'Số lượng công cụ khám phá vượt quá giới hạn tối đa (60 công cụ).',
  ENABLED_TOOL_QUOTA_EXCEEDED:
    'Đã đạt giới hạn tối đa 40 công cụ được bật cho mỗi kết nối.',
  TOO_MANY_REQUESTS:
    'Bạn thao tác quá nhanh. Vui lòng đợi một lát rồi thử lại.',
  INVALID_OPENAPI_YAML:
    'Đặc tả OpenAPI không phải YAML/JSON hợp lệ.',
  INVALID_OPENAPI_ROOT:
    'Đặc tả OpenAPI phải là một đối tượng JSON hoặc YAML.',
  OPENAPI_DEPTH_EXCEEDED:
    'Đặc tả OpenAPI vượt quá độ sâu lồng nhau tối đa cho phép.',
  UNSUPPORTED_YAML_VERSION:
    'Phiên bản YAML không được hỗ trợ (chỉ hỗ trợ YAML 1.2).',
  YAML_UNSAFE_TAG: 'Đặc tả chứa thẻ YAML không an toàn.',
  YAML_ALIAS_LIMIT_EXCEEDED:
    'Đặc tả OpenAPI vượt quá số lượng alias YAML cho phép.',
  YAML_UNSAFE_KEY: 'Đặc tả chứa khoá YAML không an toàn.',
  YAML_MERGE_FORBIDDEN: 'Không hỗ trợ toán tử gộp YAML (<<).',
  YAML_DUPLICATE_KEY: 'Đặc tả OpenAPI chứa khoá bị trùng lặp.',
  UNSAFE_OPENAPI_KEY: 'Đặc tả OpenAPI chứa tên thuộc tính bị cấm.',
  INVALID_OPENAPI_HEADER: 'Tên header trong đặc tả OpenAPI không hợp lệ.',
  FORBIDDEN_OPENAPI_HEADER:
    'Đặc tả OpenAPI khai báo header bị cấm (ví dụ Authorization, Host, Cookie).',
  INVALID_OPENAPI_SPEC:
    'Đặc tả OpenAPI không hợp lệ hoặc không biên dịch được thao tác nào.',
  INVALID_OPENAPI_VALUE:
    'Đặc tả OpenAPI chứa kiểu giá trị không hợp lệ hoặc không được hỗ trợ.',
  YAML_CIRCULAR_ALIAS:
    'Đặc tả OpenAPI chứa tham chiếu alias YAML vòng lặp.',
  EXTERNAL_OPENAPI_REF_FORBIDDEN:
    'Đặc tả OpenAPI không được phép dùng tham chiếu $ref trỏ ra bên ngoài tài liệu.',
  INVALID_OPENAPI_REF:
    'Định dạng tham chiếu $ref trong đặc tả OpenAPI không hợp lệ.',
  UNRESOLVED_OPENAPI_REF:
    'Không thể phân giải tham chiếu $ref trong đặc tả OpenAPI.',
  CIRCULAR_OPENAPI_REF:
    'Đặc tả OpenAPI chứa tham chiếu $ref vòng lặp.',
  OPENAPI_REF_LIMIT_EXCEEDED:
    'Đặc tả OpenAPI vượt quá số lần mở rộng tham chiếu $ref tối đa cho phép.',
  INVALID_OPENAPI_PATH:
    'Đường dẫn (path) trong đặc tả OpenAPI không hợp lệ hoặc chứa tham số đường dẫn không an toàn.',
  INVALID_OPENAPI_PARAMETER:
    'Định nghĩa tham số trong đặc tả OpenAPI không hợp lệ hoặc không được hỗ trợ.',
  FORBIDDEN_OPENAPI_QUERY_PARAM:
    'Đặc tả OpenAPI khai báo tham số query nhạy cảm hoặc bị cấm.',
  OPENAPI_SPEC_TOO_LARGE:
    'Kích thước đặc tả OpenAPI vượt quá giới hạn tối đa cho phép.',
  INVALID_EXTERNAL_SLUG:
    'Mã định danh (slug) kết nối mở rộng không hợp lệ.',
  INVALID_BASE_URL:
    'Base URL của kết nối OpenAPI không hợp lệ hoặc chứa thành phần bị cấm.',
  UNSUPPORTED_OPENAPI_VERSION:
    'Phiên bản OpenAPI không được hỗ trợ (chỉ hỗ trợ OpenAPI 3.0.x và 3.1.x).',
  INVALID_OPENAPI_PATHS:
    'Mục paths trong đặc tả OpenAPI không hợp lệ hoặc bị thiếu.',
  INVALID_OPENAPI_PATH_ITEM:
    'Định nghĩa path item trong đặc tả OpenAPI không hợp lệ.',
  INVALID_OPENAPI_OPERATION:
    'Định nghĩa thao tác (operation) trong đặc tả OpenAPI không hợp lệ.',
  MCP_HANDSHAKE_FAILED:
    'Không thể bắt tay với máy chủ MCP qua giao thức Streamable HTTP.',
  MCP_TOOLS_CAPABILITY_MISSING:
    'Máy chủ MCP không khai báo hỗ trợ danh sách công cụ (tools).',
  MCP_INVALID_RESPONSE:
    'Phản hồi từ máy chủ MCP không đúng chuẩn JSON-RPC.',
  MCP_JSONRPC_ERROR: 'Máy chủ MCP trả về lỗi khi liệt kê công cụ.',
  MCP_JSONRPC_ID_MISMATCH:
    'Phản hồi từ máy chủ MCP không khớp mã phiên yêu cầu.',
  UNSUPPORTED_MCP_PROTOCOL_VERSION:
    'Máy chủ MCP sử dụng phiên bản giao thức chưa được hỗ trợ.',
  INVALID_MCP_ENDPOINT: 'Địa chỉ Endpoint MCP không hợp lệ.',
  UNSUPPORTED_MCP_SCHEMA:
    'Schema đầu vào hoặc đầu ra của công cụ MCP vượt quá giới hạn hoặc dùng từ khóa chưa được hỗ trợ.',
  INVALID_MCP_TOOL_DEFINITION:
    'Định nghĩa công cụ từ máy chủ MCP không hợp lệ.',
  INVALID_MCP_SESSION_SCOPE:
    'Phạm vi phiên làm việc MCP không hợp lệ với kết nối hiện tại.',
  MCP_TOOL_ERROR:
    'Máy chủ MCP báo lỗi khi thực thi công cụ.',
  MCP_OUTPUT_SCHEMA_MISMATCH:
    'Kết quả từ máy chủ MCP không khớp schema đầu ra đã khai báo.',
  MCP_PROTOCOL_VERSION_DRIFT:
    'Phiên bản giao thức MCP thay đổi bất ngờ trong cùng phiên làm việc.',
  MCP_SESSION_EXPIRED:
    'Phiên làm việc với máy chủ MCP đã hết hạn. Hãy đồng bộ hoặc thử lại.',
  MCP_SERVER_REQUEST_REPLY_FAILED:
    'Không thể gửi phản hồi lại yêu cầu từ máy chủ MCP.',
  RESPONSE_TOO_LARGE:
    'Phản hồi từ máy chủ đích vượt quá dung lượng cho phép.',
  UNSUPPORTED_CONTENT_ENCODING:
    'Máy chủ đích trả về định dạng nén không được hỗ trợ.',
  ACCOUNT_INACTIVE: 'Tài khoản của bạn chưa được kích hoạt.',
  AUTH_REQUIRED:
    'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Hãy đăng nhập lại.',
  EXTERNAL_OAUTH_DISABLED:
    'Tính năng OAuth 2.0 cho kết nối mở rộng hiện đang tắt trên máy chủ.',
  OAUTH_HOSTS_NOT_CONFIRMED:
    'Cần xác nhận chính xác cả 3 tên miền OAuth2 (Authorize, Token, API/MCP) trước khi chuyển hướng.',
  CLIENT_SECRET_REQUIRED:
    'Kết nối yêu cầu Client Secret trước khi bắt đầu hoặc hoàn tất luồng OAuth2.',
  OAUTH_ISSUER_MISMATCH:
    'Máy chủ uỷ quyền (issuer) trả về không khớp với cấu hình kết nối (bảo vệ chống mix-up RFC 9700).',
  OAUTH_DUPLICATE_ISSUER_PARAM:
    'Phản hồi OAuth chứa nhiều tham số iss trùng lặp không hợp lệ.',
  OAUTH_CALLBACK_ROUTE_MISMATCH:
    'Đường dẫn callback OAuth không khớp với chế độ xác minh của kết nối.',
  OAUTH_STATE_INVALID:
    'Yêu cầu OAuth2 đã hết hạn hoặc không còn hợp lệ. Hãy bấm "Kết nối OAuth2" lại.',
  OAUTH_CALLBACK_INVALID:
    'Tham số phản hồi OAuth2 thiếu, trùng lặp hoặc không hợp lệ.',
  OAUTH_MANUAL_GRANT_FORBIDDEN:
    'Kết nối OAuth2 không cho phép nhập token thủ công; hãy dùng nút "Kết nối OAuth2".',
  OAUTH_RECONNECT_REQUIRED:
    'Phiên OAuth2 đã hết hạn hoặc bị thu hồi. Hãy kết nối lại OAuth2.',
  CONNECTOR_AUTH_SECRET_FORBIDDEN:
    'Không được lưu bí mật trong cấu hình authConfig; hãy lưu Client Secret qua khoá riêng.',
  INVALID_OAUTH_CONFIG:
    'Cấu hình OAuth2 (Authorization URL, Token URL, Client ID hoặc Expected Issuer) không hợp lệ.',
  OAUTH_NOT_CONFIGURED:
    'Kết nối này chưa được cấu hình kiểu xác thực OAuth 2.0 + PKCE.',
  OAUTH_TOKEN_EXCHANGE_FAILED:
    'Không thể trao đổi mã xác thực với máy chủ Token OAuth2.',
  RETURN_TO_INVALID:
    'Đường dẫn quay lại sau OAuth không hợp lệ.',
};

function getErrorCode(err: unknown): string | undefined {
  const rec = err as { code?: unknown; data?: { code?: unknown; error?: unknown } } | null;
  if (!rec) return undefined;
  if (typeof rec.data?.code === 'string' && rec.data.code) return rec.data.code;
  if (typeof rec.code === 'string' && rec.code) return rec.code;
  if (typeof rec.data?.error === 'string' && /^[A-Z0-9_]+$/.test(rec.data.error)) {
    return rec.data.error;
  }
  return undefined;
}

export function mapExternalError(err: unknown): string {
  const code = getErrorCode(err);
  if (code && ERROR_CODE_MESSAGES[code]) {
    return ERROR_CODE_MESSAGES[code];
  }
  return userErrorMessage(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : (err as { name?: string } | null)?.name === 'AbortError';
}

function isNativeModalOpen(dialog: HTMLDialogElement | null): boolean {
  if (!dialog || typeof dialog.showModal !== 'function') return false;
  try {
    return dialog.matches(':modal');
  } catch {
    return false;
  }
}

function defaultStep1State(workspaceId: string): Step1FormState {
  return {
    driverType: 'mcp_http',
    slug: '',
    displayName: '',
    description: '',
    targetUrl: '',
    authType: 'none',
    authOwnership: workspaceId === 'personal' ? 'shared' : 'shared',
    apiKeyPlacement: 'header',
    headerName: 'X-API-Key',
    paramName: 'api_key',
    prefix: '',
    basicUsername: '',
    authorizationUrl: '',
    tokenUrl: '',
    clientId: '',
    scopesText: '',
    issuerVerificationMode: 'rfc9207_iss',
    expectedIssuer: '',
    tokenEndpointAuthMethod: 'client_secret_post',
    rotatingRefreshTokens: true,
    keywordsText: '',
    initialSecret: '',
  };
}

function step1FromConnector(connector: ConnectorSummary): Step1FormState {
  const cfg = connector.authConfig ?? {};
  const paramNameFromCfg =
    typeof cfg.paramName === 'string' ? cfg.paramName.trim() : '';
  const queryParamFromCfg =
    typeof cfg.queryParam === 'string' ? cfg.queryParam.trim() : '';
  const placement =
    cfg.in === 'query' ||
    cfg.location === 'query' ||
    cfg.placement === 'query' ||
    (cfg.in !== 'header' &&
      (paramNameFromCfg.length > 0 || queryParamFromCfg.length > 0))
      ? 'query'
      : 'header';
  const defaultHeader =
    connector.authType === 'api_key' ? 'X-API-Key' : 'Authorization';
  const defaultPrefix = connector.authType === 'bearer' ? 'Bearer' : '';
  const issuerVerificationMode: ExternalOAuthIssuerVerificationMode =
    cfg.issuerVerificationMode === 'dedicated_redirect_uri'
      ? 'dedicated_redirect_uri'
      : 'rfc9207_iss';
  const tokenEndpointAuthMethod: ExternalOAuthTokenAuthMethod =
    cfg.tokenEndpointAuthMethod === 'client_secret_basic' ||
    cfg.tokenEndpointAuthMethod === 'none'
      ? cfg.tokenEndpointAuthMethod
      : 'client_secret_post';
  return {
    driverType: connector.driverType,
    slug: connector.slug,
    displayName: connector.displayName,
    description: connector.description ?? '',
    targetUrl:
      connector.driverType === 'mcp_http'
        ? (connector.endpointUrl ?? '')
        : (connector.baseUrl ?? ''),
    authType: connector.authType,
    authOwnership: connector.authOwnership,
    apiKeyPlacement: placement,
    headerName: typeof cfg.headerName === 'string' ? cfg.headerName : defaultHeader,
    paramName: paramNameFromCfg || queryParamFromCfg || 'api_key',
    prefix: typeof cfg.prefix === 'string' ? cfg.prefix : defaultPrefix,
    basicUsername: typeof cfg.username === 'string' ? cfg.username : '',
    authorizationUrl: typeof cfg.authorizationUrl === 'string' ? cfg.authorizationUrl : '',
    tokenUrl: typeof cfg.tokenUrl === 'string' ? cfg.tokenUrl : '',
    clientId: typeof cfg.clientId === 'string' ? cfg.clientId : '',
    scopesText: Array.isArray(cfg.scopes)
      ? cfg.scopes.filter((s): s is string => typeof s === 'string').join(' ')
      : '',
    issuerVerificationMode,
    expectedIssuer: typeof cfg.expectedIssuer === 'string' ? cfg.expectedIssuer : '',
    tokenEndpointAuthMethod,
    rotatingRefreshTokens: cfg.rotatingRefreshTokens !== false,
    keywordsText: Array.isArray(connector.keywords) ? connector.keywords.join(', ') : '',
    initialSecret: '',
  };
}

function parseScopes(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );
}

function validateOAuthHttpUrlField(
  rawValue: string,
  label: string,
  options?: { forbidQuery?: boolean },
): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return `Vui lòng nhập ${label}.`;
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return `${label} chứa ký tự điều khiển không hợp lệ.`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return `${label} phải dùng giao thức https:// hoặc http://.`;
    }
    if (parsed.username || parsed.password) {
      return `${label} không được chứa tên đăng nhập hoặc mật khẩu.`;
    }
    if (parsed.hash || trimmed.includes('#')) {
      return `${label} không được chứa #fragment.`;
    }
    if (options?.forbidQuery && (parsed.search || trimmed.includes('?'))) {
      return `${label} không được chứa query string.`;
    }
    if (!options?.forbidQuery) {
      for (const key of parsed.searchParams.keys()) {
        const normalized = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (
          normalized &&
          (SECRET_QUERY_KEY_NAMES.has(normalized) || SECRET_QUERY_SUFFIX_RE.test(normalized))
        ) {
          return `${label} không được chứa tham số bí mật trên URL.`;
        }
      }
    }
    return undefined;
  } catch {
    return `${label} không phải URL hợp lệ.`;
  }
}

function validateStep1(
  form: Step1FormState,
  isEditing: boolean,
): Partial<Record<keyof Step1FormState, string>> {
  const errors: Partial<Record<keyof Step1FormState, string>> = {};

  if (!isEditing) {
    const slug = form.slug.trim();
    if (!slug) {
      errors.slug = 'Vui lòng nhập mã định danh (slug) cho kết nối.';
    } else if (!SLUG_RE.test(slug)) {
      errors.slug =
        'Slug phải dài 2–32 ký tự, bắt đầu bằng chữ thường và chỉ gồm a-z, 0-9, "-", "_".';
    } else if (slug === 'ext' || slug === 'external') {
      errors.slug = 'Slug này thuộc hệ thống, hãy chọn slug khác.';
    }
  }

  const displayName = form.displayName.trim();
  if (!displayName) {
    errors.displayName = 'Vui lòng nhập tên hiển thị.';
  } else if (displayName.length > 80) {
    errors.displayName = 'Tên hiển thị tối đa 80 ký tự.';
  }

  const rawUrl = form.targetUrl.trim();
  if (!rawUrl) {
    errors.targetUrl =
      form.driverType === 'mcp_http'
        ? 'Vui lòng nhập Endpoint URL của máy chủ MCP.'
        : 'Vui lòng nhập Base URL của API OpenAPI.';
  } else {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        errors.targetUrl = 'URL phải dùng giao thức https:// hoặc http://.';
      } else if (parsed.username || parsed.password) {
        errors.targetUrl = 'URL không được chứa tên đăng nhập hoặc mật khẩu.';
      } else if (form.driverType === 'openapi_rest') {
        if (parsed.search || parsed.hash) {
          errors.targetUrl = 'Base URL của OpenAPI không được chứa query string hoặc #fragment.';
        }
      } else {
        for (const key of parsed.searchParams.keys()) {
          const normalized = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
          if (
            normalized &&
            (SECRET_QUERY_KEY_NAMES.has(normalized) || SECRET_QUERY_SUFFIX_RE.test(normalized))
          ) {
            errors.targetUrl = 'Endpoint URL không được chứa tham số bí mật trên URL.';
            break;
          }
        }
      }
    } catch {
      errors.targetUrl = 'URL đích không hợp lệ (ví dụ: https://mcp.northwind.example/stream).';
    }
  }

  if (
    form.authType === 'bearer' ||
    form.authType === 'basic' ||
    (form.authType === 'api_key' && form.apiKeyPlacement === 'header')
  ) {
    const header = form.headerName.trim();
    if (form.authType === 'api_key' && !header) {
      errors.headerName = 'Vui lòng nhập tên header cho API Key.';
    } else if (header) {
      const lower = header.toLowerCase();
      if (!HEADER_NAME_RE.test(header)) {
        errors.headerName = 'Tên HTTP header chứa ký tự không hợp lệ.';
      } else if (
        FORBIDDEN_AUTH_HEADERS.has(lower) ||
        lower.startsWith('x-forwarded-') ||
        lower.startsWith('proxy-')
      ) {
        errors.headerName = 'Tên header này nằm trong danh sách bị cấm vì lý do bảo mật.';
      }
    }
  }

  if (form.authType === 'api_key' && form.apiKeyPlacement === 'query') {
    const param = form.paramName.trim();
    if (!param) {
      errors.paramName = 'Vui lòng nhập tên tham số query cho API Key.';
    } else if (!QUERY_PARAM_RE.test(param)) {
      errors.paramName = 'Tên tham số query không được chứa khoảng trắng hoặc ký tự đặc biệt.';
    }
  }

  if (form.authType === 'basic') {
    const user = form.basicUsername.trim();
    if (user.includes(':')) {
      errors.basicUsername = 'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).';
    } else if (form.initialSecret.trim().length > 0 && !user) {
      errors.basicUsername = 'Vui lòng nhập tên đăng nhập Basic Auth cùng với mật khẩu.';
    }
  }

  if (form.authType === 'oauth2_pkce') {
    const authUrlErr = validateOAuthHttpUrlField(form.authorizationUrl, 'Authorization URL');
    if (authUrlErr) errors.authorizationUrl = authUrlErr;

    const tokenUrlErr = validateOAuthHttpUrlField(form.tokenUrl, 'Token URL', {
      forbidQuery: true,
    });
    if (tokenUrlErr) errors.tokenUrl = tokenUrlErr;

    const clientId = form.clientId.trim();
    if (!clientId) {
      errors.clientId = 'Vui lòng nhập Client ID.';
    } else if (clientId.length > 256 || /[\u0000-\u001F\u007F]/.test(clientId)) {
      errors.clientId = 'Client ID không hợp lệ (tối đa 256 ký tự, không chứa ký tự điều khiển).';
    }

    const expectedIssuerErr = validateOAuthHttpUrlField(form.expectedIssuer, 'Expected Issuer', {
      forbidQuery: true,
    });
    if (expectedIssuerErr) {
      errors.expectedIssuer = expectedIssuerErr;
    } else if (/\s/.test(form.expectedIssuer.trim())) {
      errors.expectedIssuer = 'Expected Issuer không được chứa khoảng trắng.';
    }

    const scopes = parseScopes(form.scopesText);
    if (scopes.length > 50 || scopes.some((s) => s.length > 256)) {
      errors.scopesText = 'Danh sách Scopes tối đa 50 mục, mỗi mục không quá 256 ký tự.';
    }
  }

  return errors;
}

function buildAuthConfig(form: Step1FormState): Record<string, unknown> {
  if (form.authType === 'none') return {};
  if (form.authType === 'oauth2_pkce') {
    return {
      authorizationUrl: form.authorizationUrl.trim(),
      tokenUrl: form.tokenUrl.trim(),
      clientId: form.clientId.trim(),
      scopes: parseScopes(form.scopesText),
      issuerVerificationMode: form.issuerVerificationMode,
      expectedIssuer: form.expectedIssuer.trim(),
      tokenEndpointAuthMethod: form.tokenEndpointAuthMethod,
      rotatingRefreshTokens: form.rotatingRefreshTokens,
    };
  }
  if (form.authType === 'api_key') {
    if (form.apiKeyPlacement === 'query') {
      return {
        in: 'query',
        paramName: form.paramName.trim() || 'api_key',
      };
    }
    const cfg: Record<string, unknown> = {
      in: 'header',
      headerName: form.headerName.trim() || 'X-API-Key',
    };
    if (form.prefix.trim()) cfg.prefix = form.prefix.trim();
    return cfg;
  }
  if (form.authType === 'bearer') {
    return {
      headerName: form.headerName.trim() || 'Authorization',
      prefix: form.prefix.trim() || 'Bearer',
    };
  }
  // basic
  const cfg: Record<string, unknown> = {
    headerName: form.headerName.trim() || 'Authorization',
  };
  if (form.basicUsername.trim()) cfg.username = form.basicUsername.trim();
  return cfg;
}

function buildSecretPayload(
  authType: ExternalConnectorAuthType,
  secretValue: string,
  username?: string,
): Record<string, unknown> {
  if (authType === 'api_key') return { apiKey: secretValue };
  if (authType === 'bearer') return { accessToken: secretValue };
  if (authType === 'basic') return { username: username ?? '', password: secretValue };
  return {};
}

function parseKeywords(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );
}

function haveSameStep1Auth(
  form: Step1FormState,
  baseline: Step1FormState,
  workspaceId: string,
): boolean {
  const formOwnership: ExternalConnectorAuthOwnership =
    workspaceId === 'personal' ? 'shared' : form.authOwnership;
  const baseOwnership: ExternalConnectorAuthOwnership =
    workspaceId === 'personal' ? 'shared' : baseline.authOwnership;
  if (form.authType !== baseline.authType || formOwnership !== baseOwnership) {
    return false;
  }
  if (form.authType === 'oauth2_pkce') {
    const formScopes = parseScopes(form.scopesText);
    const baseScopes = parseScopes(baseline.scopesText);
    return (
      form.authorizationUrl.trim() === baseline.authorizationUrl.trim() &&
      form.tokenUrl.trim() === baseline.tokenUrl.trim() &&
      form.clientId.trim() === baseline.clientId.trim() &&
      form.issuerVerificationMode === baseline.issuerVerificationMode &&
      form.expectedIssuer.trim() === baseline.expectedIssuer.trim() &&
      form.tokenEndpointAuthMethod === baseline.tokenEndpointAuthMethod &&
      form.rotatingRefreshTokens === baseline.rotatingRefreshTokens &&
      formScopes.length === baseScopes.length &&
      formScopes.every((scope, idx) => scope === baseScopes[idx])
    );
  }
  return (
    form.apiKeyPlacement === baseline.apiKeyPlacement &&
    form.headerName.trim() === baseline.headerName.trim() &&
    form.paramName.trim() === baseline.paramName.trim() &&
    form.prefix.trim() === baseline.prefix.trim() &&
    form.basicUsername.trim() === baseline.basicUsername.trim()
  );
}

function buildStep1UpdatePatch(
  form: Step1FormState,
  baseline: Step1FormState | null,
  workspaceId: string,
): UpdateExternalConnectorRequest {
  const effectiveOwnership: ExternalConnectorAuthOwnership =
    workspaceId === 'personal' ? 'shared' : form.authOwnership;
  const keywords = parseKeywords(form.keywordsText);
  const targetUrl = form.targetUrl.trim();
  const displayName = form.displayName.trim();
  const description = form.description.trim();

  if (!baseline) {
    return {
      displayName,
      description,
      ...(form.driverType === 'mcp_http'
        ? { endpointUrl: targetUrl }
        : { baseUrl: targetUrl }),
      authType: form.authType,
      authOwnership: effectiveOwnership,
      authConfig: buildAuthConfig(form),
      keywords,
    };
  }

  const patch: UpdateExternalConnectorRequest = {};
  if (displayName !== baseline.displayName.trim()) {
    patch.displayName = displayName;
  }
  if (description !== baseline.description.trim()) {
    patch.description = description;
  }
  const baseKeywords = parseKeywords(baseline.keywordsText);
  if (
    keywords.length !== baseKeywords.length ||
    keywords.some((kw, index) => kw !== baseKeywords[index])
  ) {
    patch.keywords = keywords;
  }
  if (targetUrl !== baseline.targetUrl.trim()) {
    if (form.driverType === 'mcp_http') {
      patch.endpointUrl = targetUrl;
    } else {
      patch.baseUrl = targetUrl;
    }
  }
  if (!haveSameStep1Auth(form, baseline, workspaceId)) {
    patch.authType = form.authType;
    patch.authOwnership = effectiveOwnership;
    patch.authConfig = buildAuthConfig(form);
  }
  return patch;
}

function authTypeLabel(authType: ExternalConnectorAuthType): string {
  switch (authType) {
    case 'none':
      return 'Không xác thực';
    case 'api_key':
      return 'API Key';
    case 'bearer':
      return 'Bearer Token';
    case 'basic':
      return 'Basic Auth';
    case 'oauth2_pkce':
      return 'OAuth 2.0 + PKCE';
  }
}

function secretFieldLabel(authType: ExternalConnectorAuthType): string {
  switch (authType) {
    case 'api_key':
      return 'API Key';
    case 'bearer':
      return 'Bearer Token';
    case 'basic':
      return 'Mật khẩu Basic Auth';
    case 'oauth2_pkce':
      return 'Client Secret';
    default:
      return 'Khoá bí mật';
  }
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'com.vn',
  'net.vn',
  'org.vn',
  'gov.vn',
  'edu.vn',
  'com.au',
  'co.jp',
  'com.sg',
  'com.br',
  'co.nz',
  'co.kr',
  'com.tw',
  'com.hk',
]);

function extractBaseDomain(host: string): string {
  const trimmed = host.trim().toLowerCase();
  const portMatch = trimmed.match(/:\d+$/);
  const portSuffix = portMatch ? portMatch[0] : '';
  const withoutPort = portSuffix ? trimmed.slice(0, -portSuffix.length) : trimmed;
  if (
    withoutPort === 'localhost' ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(withoutPort) ||
    withoutPort.startsWith('[')
  ) {
    return trimmed;
  }
  const labels = withoutPort.split('.').filter(Boolean);
  if (labels.length <= 2) return `${withoutPort}${portSuffix}`;
  const lastTwo = labels.slice(-2).join('.');
  const base =
    labels.length >= 3 && MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)
      ? labels.slice(-3).join('.')
      : lastTwo;
  return `${base}${portSuffix}`;
}

function areOAuthHostsDifferentBaseDomain(hosts: {
  authorizeHost: string;
  tokenHost: string;
  resourceHost: string;
}): boolean {
  const baseDomains = new Set([
    extractBaseDomain(hosts.authorizeHost),
    extractBaseDomain(hosts.tokenHost),
    extractBaseDomain(hosts.resourceHost),
  ]);
  return baseDomains.size > 1;
}

function OAuthRedirectUriBlock({
  oauthMeta,
  copied,
  onCopy,
}: {
  oauthMeta: ExternalOAuthPublicMeta;
  copied: boolean;
  onCopy: (uri: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
          Redirect URI (Callback URL)
        </span>
        <span className="ext-pill ext-pill-neutral">
          {oauthMeta.issuerVerificationMode === 'rfc9207_iss'
            ? 'RFC 9207 iss'
            : 'Callback URL riêng'}
        </span>
      </div>
      <div className="ext-redirect-box">
        <code
          data-testid="oauth-redirect-uri"
          className="ext-redirect-code font-mono"
        >
          {oauthMeta.redirectUri}
        </code>
        <button
          type="button"
          className="ps-btn-quiet text-xs"
          onClick={() => onCopy(oauthMeta.redirectUri)}
        >
          {copied ? 'Đã sao chép' : 'Sao chép URL Callback'}
        </button>
      </div>
    </div>
  );
}

function getToolMethod(tool: ExternalConnectorToolDto): string {
  const raw = tool.transportSpec?.method ?? tool.transportSpec?.httpMethod;
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function isMutatingReadForbidden(
  connector: ConnectorSummary,
  tool: ExternalConnectorToolDto,
): boolean {
  if (connector.driverType !== 'openapi_rest') return false;
  const method = getToolMethod(tool);
  return method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

function isOpenApiPostTool(
  connector: ConnectorSummary,
  tool: ExternalConnectorToolDto,
): boolean {
  return connector.driverType === 'openapi_rest' && getToolMethod(tool) === 'POST';
}

const DIALOG_FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function getDialogFocusables(dialog: HTMLDialogElement): HTMLElement[] {
  return Array.from(
    dialog.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR),
  ).filter((el) => !el.hidden && !el.closest('[hidden]'));
}

function policyDraftKey(connectorId: string, toolKey: string): string {
  return `${connectorId}:${toolKey}`;
}

function ReapprovalAlertBanner({
  count,
  onOpenWizard,
}: {
  count: number;
  onOpenWizard?: () => void;
}) {
  if (count <= 0) return null;
  return (
    <div
      role="alert"
      className="ext-banner ext-banner-danger flex flex-wrap items-center justify-between gap-3"
    >
      <div>
        <strong>{`Có ${count} công cụ thay đổi định nghĩa`}</strong>
        <p className="text-xs mt-0.5">
          Các công cụ này đã bị tạm khóa tự động (needs_reapproval). Hãy kiểm tra lại bảng bên dưới trước khi bật lại.
        </p>
      </div>
      {onOpenWizard ? (
        <button
          type="button"
          className="ps-btn-quiet text-xs"
          onClick={onOpenWizard}
        >
          Mở bước Duyệt Policy
        </button>
      ) : null}
    </div>
  );
}

function DisappearedToolsBanner({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <div className="ext-banner ext-banner-warning">
      {`Có ${count} công cụ không còn xuất hiện trên máy chủ ở lần đồng bộ gần nhất (đã tự động vô hiệu hoá).`}
    </div>
  );
}

function initPolicyDraft(tool: ExternalConnectorToolDto): ToolPolicyDraft {
  const hasAllowlists =
    tool.paramAllowlists && Object.keys(tool.paramAllowlists).length > 0;
  return {
    sideEffect: tool.sideEffect,
    riskLevel: tool.riskLevel,
    allowPostRead: Boolean(tool.allowPostRead),
    allowlistText: hasAllowlists ? JSON.stringify(tool.paramAllowlists, null, 2) : '',
    allowlistError: '',
  };
}

function parseAllowlistsText(
  raw: string,
): { ok: true; value: ExternalParamAllowlists | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Giới hạn tham số phải là đối tượng JSON (ví dụ {"project_code":{"prefixes":["NW-"]}}).',
      };
    }
    return { ok: true, value: parsed as ExternalParamAllowlists };
  } catch {
    return { ok: false, error: 'JSON giới hạn tham số không hợp lệ.' };
  }
}

function policyBadgeMeta(status: ExternalConnectorToolDto['policyStatus']): {
  label: string;
  tone: 'positive' | 'warning' | 'danger' | 'neutral';
} {
  switch (status) {
    case 'enabled':
      return { label: 'Đã bật', tone: 'positive' };
    case 'needs_reapproval':
      return { label: 'Cần duyệt lại (thay đổi định nghĩa)', tone: 'danger' };
    case 'disabled':
      return { label: 'Đã tắt', tone: 'neutral' };
    case 'pending_review':
    default:
      return { label: 'Chờ duyệt', tone: 'warning' };
  }
}

function credentialBadgeMeta(status: ExternalCredentialMetadataDto['status']): {
  label: string;
  tone: 'positive' | 'danger' | 'neutral';
} {
  switch (status) {
    case 'active':
      return { label: 'Đang hoạt động', tone: 'positive' };
    case 'reconnect_required':
      return { label: 'Cần kết nối lại', tone: 'danger' };
    case 'revoked':
    default:
      return { label: 'Đã thu hồi', tone: 'neutral' };
  }
}

interface PolicyReviewTableProps {
  connector: ConnectorSummary;
  tools: ExternalConnectorToolDto[];
  drafts: Record<string, ToolPolicyDraft>;
  canManageShared: boolean;
  busyToolKey: string | null;
  captionId: string;
  prefixId: string;
  onDraftChange: (toolKey: string, next: ToolPolicyDraft) => void;
  onApprove: (tool: ExternalConnectorToolDto) => void;
  onDisable: (tool: ExternalConnectorToolDto) => void;
}

function PolicyReviewTable({
  connector,
  tools,
  drafts,
  canManageShared,
  busyToolKey,
  captionId,
  prefixId,
  onDraftChange,
  onApprove,
  onDisable,
}: PolicyReviewTableProps) {
  if (tools.length === 0) {
    return (
      <div className="ps-panel p-4 text-sm text-[#51463E] dark:text-[#D7CEC4]">
        Chưa có công cụ nào được đồng bộ từ kết nối này.
      </div>
    );
  }

  return (
    <div
      tabIndex={0}
      role="region"
      aria-labelledby={captionId}
      className="ext-table-wrapper"
    >
      <table className="ext-policy-table">
        <caption id={captionId}>
          Danh sách công cụ và chính sách kiểm duyệt ({tools.length})
        </caption>
        <thead>
          <tr>
            <th scope="col">Công cụ</th>
            <th scope="col">Trạng thái</th>
            <th scope="col">Tác động &amp; Rủi ro</th>
            <th scope="col">Giới hạn tham số</th>
            <th scope="col">Hành động</th>
          </tr>
        </thead>
        <tbody>
          {tools.map((tool) => {
            const draft =
              drafts[policyDraftKey(connector.id, tool.toolKey)] ?? initPolicyDraft(tool);
            const badge = policyBadgeMeta(tool.policyStatus);
            const disappeared = tool.discoveryStatus === 'disappeared';
            const readBlocked = isMutatingReadForbidden(connector, tool);
            const isPost = isOpenApiPostTool(connector, tool);
            const method = getToolMethod(tool);
            const showReadOnlyHint =
              connector.driverType === 'mcp_http' &&
              tool.serverHints?.readOnlyHint === true;
            const fullName =
              tool.fullToolName ?? tool.toolName ?? `ext.${connector.slug}.${tool.toolKey}`;
            const rowBusy = busyToolKey === tool.toolKey;
            const sideId = `${prefixId}-side-${tool.toolKey}`;
            const riskId = `${prefixId}-risk-${tool.toolKey}`;
            const postReadId = `${prefixId}-postread-${tool.toolKey}`;
            const allowId = `${prefixId}-allow-${tool.toolKey}`;

            return (
              <tr key={tool.toolKey}>
                <th scope="row">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[13px] text-[#1a0e08] dark:text-[#F3EEE8]">
                        {tool.toolKey}
                      </span>
                      {method ? (
                        <span className="ext-pill ext-pill-neutral font-mono">
                          {method}
                        </span>
                      ) : null}
                    </div>
                    <div className="font-mono text-[11px] font-normal text-[#6A5F56] dark:text-[#AFA59A] break-all">
                      {fullName}
                    </div>
                    {tool.description ? (
                      <p className="text-xs font-normal text-[#51463E] dark:text-[#D7CEC4]">
                        {tool.description}
                      </p>
                    ) : null}
                    {showReadOnlyHint ? (
                      <p className="ext-banner ext-banner-warning text-xs font-normal mt-1">
                        Máy chủ gắn nhãn chỉ đọc (readOnlyHint), nhưng mặc định vẫn xem là thao tác ghi — chỉ chuyển sang Đọc sau khi tự xác minh.
                      </p>
                    ) : null}
                  </div>
                </th>
                <td>
                  <div className="flex flex-col items-start gap-1.5">
                    <span className={`ext-pill ext-pill-${badge.tone}`}>
                      {badge.label}
                    </span>
                    {disappeared ? (
                      <span className="ext-pill ext-pill-danger">
                        Không còn trên máy chủ
                      </span>
                    ) : null}
                    {tool.approvedDefinitionHash &&
                    tool.approvedDefinitionHash !== tool.definitionHash ? (
                      <span className="text-[11px] text-[#B91C1C] dark:text-[#FCA5A5]">
                        Hash định nghĩa đã thay đổi so với bản đã duyệt.
                      </span>
                    ) : null}
                  </div>
                </td>
                <td>
                  <div className="space-y-2 min-w-[160px]">
                    <div>
                      <label htmlFor={sideId} className="sr-only">
                        {`Loại tác động cho ${tool.toolKey}`}
                      </label>
                      <select
                        id={sideId}
                        aria-label={`Loại tác động cho ${tool.toolKey}`}
                        disabled={!canManageShared || disappeared || rowBusy}
                        value={draft.sideEffect}
                        onChange={(e) => {
                          const nextSide = e.target.value as ExternalToolSideEffect;
                          onDraftChange(tool.toolKey, {
                            ...draft,
                            sideEffect: nextSide,
                            allowPostRead:
                              nextSide === 'read' ? draft.allowPostRead : false,
                          });
                        }}
                        className="ext-field-select text-xs"
                      >
                        <option value="write">Ghi (Write)</option>
                        <option value="read" disabled={readBlocked}>
                          Đọc (Read)
                        </option>
                      </select>
                      {readBlocked ? (
                        <p className="text-[11px] text-[#6A5F56] dark:text-[#AFA59A] mt-1">
                          {`${method} không thể hạ xuống Đọc.`}
                        </p>
                      ) : null}
                    </div>
                    {isPost && draft.sideEffect === 'read' ? (
                      <label
                        htmlFor={postReadId}
                        className="flex items-start gap-2 text-xs text-[#1a0e08] dark:text-[#F3EEE8] cursor-pointer"
                      >
                        <input
                          id={postReadId}
                          type="checkbox"
                          disabled={!canManageShared || disappeared || rowBusy}
                          checked={draft.allowPostRead}
                          onChange={(e) =>
                            onDraftChange(tool.toolKey, {
                              ...draft,
                              allowPostRead: e.target.checked,
                            })
                          }
                          className="mt-0.5"
                        />
                        <span>Cho phép coi POST là thao tác Đọc</span>
                      </label>
                    ) : null}
                    <div>
                      <label htmlFor={riskId} className="sr-only">
                        {`Mức rủi ro cho ${tool.toolKey}`}
                      </label>
                      <select
                        id={riskId}
                        aria-label={`Mức rủi ro cho ${tool.toolKey}`}
                        disabled={!canManageShared || disappeared || rowBusy}
                        value={draft.riskLevel}
                        onChange={(e) =>
                          onDraftChange(tool.toolKey, {
                            ...draft,
                            riskLevel: e.target.value as ExternalToolRiskLevel,
                          })
                        }
                        className="ext-field-select text-xs"
                      >
                        <option value="low">Rủi ro thấp</option>
                        <option value="medium">Rủi ro trung bình</option>
                        <option value="high">Rủi ro cao</option>
                      </select>
                    </div>
                  </div>
                </td>
                <td>
                  <div className="min-w-[180px]">
                    <label htmlFor={allowId} className="sr-only">
                      {`Giới hạn tham số cho ${tool.toolKey}`}
                    </label>
                    <textarea
                      id={allowId}
                      aria-label={`Giới hạn tham số cho ${tool.toolKey}`}
                      aria-invalid={draft.allowlistError ? 'true' : 'false'}
                      aria-describedby={
                        draft.allowlistError ? `${allowId}-err` : undefined
                      }
                      rows={2}
                      disabled={!canManageShared || disappeared || rowBusy}
                      value={draft.allowlistText}
                      onChange={(e) =>
                        onDraftChange(tool.toolKey, {
                          ...draft,
                          allowlistText: e.target.value,
                          allowlistError: '',
                        })
                      }
                      placeholder='{"project_code":{"prefixes":["NW-"]}}'
                      className="ext-field-textarea font-mono text-xs"
                    />
                    {draft.allowlistError ? (
                      <p id={`${allowId}-err`} className="ext-field-error">
                        {draft.allowlistError}
                      </p>
                    ) : null}
                  </div>
                </td>
                <td>
                  {canManageShared ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={disappeared || rowBusy}
                        onClick={() => onApprove(tool)}
                        className="ps-btn text-xs"
                      >
                        {rowBusy ? 'Đang lưu...' : 'Duyệt & Bật'}
                      </button>
                      <button
                        type="button"
                        disabled={
                          disappeared || tool.policyStatus === 'disabled' || rowBusy
                        }
                        onClick={() => onDisable(tool)}
                        className="ps-btn-quiet text-xs"
                      >
                        Tắt
                      </button>
                    </div>
                  ) : (
                    <span className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                      Chỉ xem
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ExternalConnectors({
  workspaceId,
  canManageShared,
}: ExternalConnectorsProps) {
  const uid = useId();
  const [connectors, setConnectors] = useState<ConnectorSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ExternalConnectorDetailResponse | null>(null);
  const [auditLogs, setAuditLogs] = useState<ExternalConnectorAuditLogDto[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [oauthEnabled, setOAuthEnabled] = useState(false);
  const [featureDisabled, setFeatureDisabled] = useState(false);
  const [stubbedUnavailable, setStubbedUnavailable] = useState(false);
  const [bannerError, setBannerError] = useState('');
  const [bannerNotice, setBannerNotice] = useState('');

  // Wizard state
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<WizardStep>(1);
  const [editingConnectorId, setEditingConnectorId] = useState<string | null>(null);
  const [step1Form, setStep1Form] = useState<Step1FormState>(() =>
    defaultStep1State(workspaceId),
  );
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});
  const [submittedStep1, setSubmittedStep1] = useState(false);
  const [wizardError, setWizardError] = useState('');
  const [wizardNotice, setWizardNotice] = useState('');
  const [wizardBusy, setWizardBusy] = useState(false);
  const [specText, setSpecText] = useState('');
  const [syncTruncationWarning, setSyncTruncationWarning] = useState(false);

  // Policy drafts & action states
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, ToolPolicyDraft>>({});
  const [busyToolKey, setBusyToolKey] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Credential reconnect / member_grant / OAuth2 client_secret inline state
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const [reconnectSecret, setReconnectSecret] = useState('');
  const [reconnectUsername, setReconnectUsername] = useState('');
  const [memberSecret, setMemberSecret] = useState('');
  const [memberUsername, setMemberUsername] = useState('');
  const [clientSecretInput, setClientSecretInput] = useState('');
  const [copiedRedirectUri, setCopiedRedirectUri] = useState(false);

  // 3-Hostname OAuth2 confirmation modal state
  const [oauthConfirmConnector, setOAuthConfirmConnector] = useState<ConnectorSummary | null>(null);
  const [oauthStartError, setOAuthStartError] = useState('');

  // Delete confirm state
  const [deleteTarget, setDeleteTarget] = useState<ConnectorSummary | null>(null);

  // Accessible live region announcement
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  // Refs for AbortController & epoch hygiene
  const requestEpochRef = useRef(0);
  const detailEpochRef = useRef(0);
  const detailControllerRef = useRef<AbortController | null>(null);
  const controllersRef = useRef(new Set<AbortController>());
  const editBaselineRef = useRef<Step1FormState | null>(null);
  const wizardDialogRef = useRef<HTMLDialogElement>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const oauthConfirmDialogRef = useRef<HTMLDialogElement>(null);
  const oauthStartControllerRef = useRef<AbortController | null>(null);
  const cancelDeleteBtnRef = useRef<HTMLButtonElement>(null);
  const wizardOpenerRef = useRef<HTMLElement | null>(null);
  const deleteOpenerRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Field refs for moving focus to first invalid field
  const slugRef = useRef<HTMLInputElement>(null);
  const displayNameRef = useRef<HTMLInputElement>(null);
  const targetUrlRef = useRef<HTMLInputElement>(null);
  const headerNameRef = useRef<HTMLInputElement>(null);
  const paramNameRef = useRef<HTMLInputElement>(null);
  const basicUsernameRef = useRef<HTMLInputElement>(null);
  const authorizationUrlRef = useRef<HTMLInputElement>(null);
  const tokenUrlRef = useRef<HTMLInputElement>(null);
  const clientIdRef = useRef<HTMLInputElement>(null);
  const expectedIssuerRef = useRef<HTMLInputElement>(null);

  const registerController = useCallback(() => {
    const controller = new AbortController();
    controllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseController = useCallback((controller: AbortController) => {
    controllersRef.current.delete(controller);
  }, []);

  const abortAllRequests = useCallback(() => {
    detailControllerRef.current = null;
    for (const controller of controllersRef.current) {
      controller.abort();
    }
    controllersRef.current.clear();
  }, []);

  const clearCredentialInputs = useCallback(() => {
    setReconnectSecret('');
    setReconnectUsername('');
    setMemberSecret('');
    setMemberUsername('');
    setClientSecretInput('');
    setStep1Form((prev) => (prev.initialSecret ? { ...prev, initialSecret: '' } : prev));
  }, []);

  const clearSelectedConnectorState = useCallback(() => {
    setDetail(null);
    setAuditLogs([]);
    setPolicyDrafts({});
    setSyncTruncationWarning(false);
    setReconnectOpen(false);
    setCopiedRedirectUri(false);
    setOAuthConfirmConnector(null);
    setOAuthStartError('');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    clearCredentialInputs();
    setBusyToolKey(null);
  }, [clearCredentialInputs]);

  const syncPolicyDraftsFromTools = useCallback(
    (connectorId: string, tools: ExternalConnectorToolDto[]) => {
      setPolicyDrafts((prev) => {
        const next: Record<string, ToolPolicyDraft> = {};
        for (const tool of tools) {
          const key = policyDraftKey(connectorId, tool.toolKey);
          next[key] = prev[key]
            ? {
                ...prev[key],
                sideEffect: tool.sideEffect,
                riskLevel: tool.riskLevel,
                allowPostRead: tool.allowPostRead,
              }
            : initPolicyDraft(tool);
        }
        return next;
      });
    },
    [],
  );

  const loadDetail = useCallback(
    async (connectorId: string, wsId: string, epoch: number) => {
      detailControllerRef.current?.abort();
      detailEpochRef.current += 1;
      const detailEpoch = detailEpochRef.current;
      const controller = registerController();
      detailControllerRef.current = controller;
      setLoadingDetail(true);
      try {
        const res = await apiClient.getExternalConnector(
          connectorId,
          wsId,
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          epoch !== requestEpochRef.current ||
          detailEpoch !== detailEpochRef.current
        ) {
          return;
        }
        if (!res || !res.connector) return;
        setDetail(res);
        if (typeof res.oauthEnabled === 'boolean') {
          setOAuthEnabled(res.oauthEnabled);
        }
        setConnectors((prev) =>
          prev.some((c) => c.id === res.connector.id)
            ? prev.map((c) => (c.id === res.connector.id ? res.connector : c))
            : prev,
        );
        syncPolicyDraftsFromTools(res.connector.id, res.tools ?? []);

        if (canManageShared) {
          try {
            const auditRes = await apiClient.listExternalConnectorAudit(
              connectorId,
              wsId,
              controller.signal,
            );
            if (
              controller.signal.aborted ||
              epoch !== requestEpochRef.current ||
              detailEpoch !== detailEpochRef.current
            ) {
              return;
            }
            setAuditLogs(Array.isArray(auditRes?.auditLogs) ? auditRes.auditLogs : []);
          } catch (auditErr) {
            if (
              isAbortError(auditErr) ||
              controller.signal.aborted ||
              epoch !== requestEpochRef.current ||
              detailEpoch !== detailEpochRef.current
            ) {
              return;
            }
            setAuditLogs([]);
          }
        } else {
          setAuditLogs([]);
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          epoch !== requestEpochRef.current ||
          detailEpoch !== detailEpochRef.current
        ) {
          return;
        }
        const code = getErrorCode(err);
        if (code === 'EXTERNAL_CONNECTORS_DISABLED') {
          setFeatureDisabled(true);
          return;
        }
        setBannerError(mapExternalError(err));
      } finally {
        if (detailControllerRef.current === controller) {
          detailControllerRef.current = null;
        }
        releaseController(controller);
        if (
          epoch === requestEpochRef.current &&
          detailEpoch === detailEpochRef.current
        ) {
          setLoadingDetail(false);
        }
      }
    },
    [canManageShared, registerController, releaseController, syncPolicyDraftsFromTools],
  );

  const loadConnectors = useCallback(
    async (wsId: string, preferredId?: string | null) => {
      const epoch = requestEpochRef.current;
      const controller = registerController();
      setLoadingList(true);
      try {
        const res = await apiClient.listExternalConnectors(wsId, controller.signal);
        if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
        if (!res || !Array.isArray(res.connectors)) {
          setStubbedUnavailable(true);
          setConnectors([]);
          setSelectedId(null);
          setDetail(null);
          return;
        }
        setStubbedUnavailable(false);
        setFeatureDisabled(false);
        setOAuthEnabled(Boolean(res.oauthEnabled));
        setConnectors(res.connectors);
        const nextSelected =
          preferredId && res.connectors.some((c) => c.id === preferredId)
            ? preferredId
            : (res.connectors[0]?.id ?? null);
        setSelectedId(nextSelected);
        if (nextSelected) {
          void loadDetail(nextSelected, wsId, epoch);
        } else {
          setDetail(null);
          setAuditLogs([]);
        }
      } catch (err) {
        if (isAbortError(err) || epoch !== requestEpochRef.current) return;
        const code = getErrorCode(err);
        const status = (err as { status?: number } | null)?.status;
        if (code === 'EXTERNAL_CONNECTORS_DISABLED') {
          setFeatureDisabled(true);
          setConnectors([]);
          setDetail(null);
        } else if (status === 404) {
          // Compatibility guard for unrelated Settings page test servers
          setStubbedUnavailable(true);
        } else {
          setBannerError(mapExternalError(err));
        }
      } finally {
        releaseController(controller);
        if (epoch === requestEpochRef.current) {
          setLoadingList(false);
        }
      }
    },
    [loadDetail, registerController, releaseController],
  );

  // Reset ALL workspace state and abort in-flight requests whenever workspaceId changes
  useEffect(() => {
    abortAllRequests();
    requestEpochRef.current += 1;
    detailEpochRef.current += 1;
    editBaselineRef.current = null;

    setConnectors([]);
    setSelectedId(null);
    clearSelectedConnectorState();
    setWizardOpen(false);
    setWizardStep(1);
    setEditingConnectorId(null);
    setStep1Form(defaultStep1State(workspaceId));
    setTouchedFields({});
    setSubmittedStep1(false);
    setWizardError('');
    setWizardNotice('');
    setSpecText('');
    setWizardBusy(false);
    setLoadingDetail(false);
    setBusyToolKey(null);
    setBusyAction(null);
    setDeleteTarget(null);
    setOAuthConfirmConnector(null);
    setOAuthStartError('');
    setOAuthEnabled(false);
    setBannerError('');
    const oauthNotice = pluginOAuthConnectionNotice.take(
      authStorage.getStoredTokens().user?.id,
    );
    setBannerNotice(oauthNotice ? 'Đã kết nối OAuth 2.0 thành công.' : '');
    setFeatureDisabled(false);
    setStubbedUnavailable(false);
    setLiveAnnouncement('');
    setLoadingList(true);

    void loadConnectors(workspaceId, oauthNotice?.connectorId ?? null);

    return () => {
      abortAllRequests();
      requestEpochRef.current += 1;
      detailEpochRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [workspaceId, abortAllRequests, clearSelectedConnectorState, loadConnectors]);

  // Native modal <dialog> lifecycle for Wizard
  useLayoutEffect(() => {
    const dialog = wizardDialogRef.current;
    if (!dialog) return;
    if (wizardOpen) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
      if (!dialog.contains(document.activeElement)) {
        const focusTarget = dialog.querySelector<HTMLElement>(
          '[autofocus]:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)',
        );
        focusTarget?.focus();
      }
      const handleFocusIn = (event: FocusEvent) => {
        const target = event.target as Node | null;
        if (
          target &&
          !dialog.contains(target) &&
          !oauthConfirmDialogRef.current?.contains(target) &&
          !deleteDialogRef.current?.contains(target)
        ) {
          const first = getDialogFocusables(dialog)[0];
          (first ?? dialog).focus();
        }
      };
      document.addEventListener('focusin', handleFocusIn);
      return () => {
        document.removeEventListener('focusin', handleFocusIn);
      };
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
        dialog.returnValue = '';
      } else {
        dialog.removeAttribute('open');
      }
      if (wizardOpenerRef.current && wizardOpenerRef.current.isConnected) {
        wizardOpenerRef.current.focus();
      }
    }
  }, [wizardOpen]);

  // Native modal <dialog> lifecycle for Delete Confirmation
  useLayoutEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (deleteTarget) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
      if (cancelDeleteBtnRef.current) {
        cancelDeleteBtnRef.current.focus();
      }
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
        dialog.returnValue = '';
      } else {
        dialog.removeAttribute('open');
      }
      if (deleteOpenerRef.current && deleteOpenerRef.current.isConnected) {
        deleteOpenerRef.current.focus();
      }
    }
  }, [deleteTarget]);

  // Native modal <dialog> lifecycle for 3-Hostname OAuth2 Confirmation (Modern Web Guidance)
  useLayoutEffect(() => {
    const dialog = oauthConfirmDialogRef.current;
    if (!dialog) return;
    if (oauthConfirmConnector) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
        dialog.returnValue = '';
      } else {
        dialog.removeAttribute('open');
        dialog.returnValue = '';
      }
    }
  }, [oauthConfirmConnector]);

  const closeOAuthConfirmModal = () => {
    oauthStartControllerRef.current?.abort();
    oauthStartControllerRef.current = null;
    const dialog = oauthConfirmDialogRef.current;
    if (dialog) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close('cancel');
      } else {
        dialog.removeAttribute('open');
      }
      dialog.returnValue = '';
    }
    setOAuthConfirmConnector(null);
    setOAuthStartError('');
  };

  const openOAuthConfirmModal = (connector: ConnectorSummary) => {
    setOAuthStartError('');
    setOAuthConfirmConnector(connector);
  };

  const closeWizard = () => {
    setWizardOpen(false);
    setWizardBusy(false);
    setEditingConnectorId(null);
    editBaselineRef.current = null;
    setWizardError('');
    setWizardNotice('');
    setPolicyDrafts({});
    clearCredentialInputs();
  };

  const openCreateWizard = () => {
    if (!canManageShared) return;
    wizardOpenerRef.current = document.activeElement as HTMLElement | null;
    editBaselineRef.current = null;
    setEditingConnectorId(null);
    setWizardBusy(false);
    setStep1Form(defaultStep1State(workspaceId));
    setTouchedFields({});
    setSubmittedStep1(false);
    setWizardError('');
    setWizardNotice('');
    setSpecText('');
    setSyncTruncationWarning(false);
    setPolicyDrafts({});
    clearCredentialInputs();
    setWizardStep(1);
    setWizardOpen(true);
  };

  const openEditWizard = (connector: ConnectorSummary, initialStep: WizardStep = 1) => {
    if (!canManageShared) return;
    wizardOpenerRef.current = document.activeElement as HTMLElement | null;
    const baseline = step1FromConnector(connector);
    editBaselineRef.current = baseline;
    setEditingConnectorId(connector.id);
    setWizardBusy(false);
    setStep1Form(baseline);
    setTouchedFields({});
    setSubmittedStep1(false);
    setWizardError('');
    setWizardNotice('');
    setSpecText('');
    setSyncTruncationWarning(false);
    clearCredentialInputs();
    setWizardStep(initialStep);
    setWizardOpen(true);
  };

  const step1Errors = validateStep1(step1Form, Boolean(editingConnectorId));
  const fieldInvalid = (key: keyof Step1FormState): boolean =>
    Boolean((submittedStep1 || touchedFields[key]) && step1Errors[key]);

  const handleFieldBlur = (key: keyof Step1FormState, label: string) => {
    setTouchedFields((prev) => ({ ...prev, [key]: true }));
    const err = step1Errors[key];
    if (err) {
      setLiveAnnouncement(`${label}: ${err}`);
    }
  };

  const handleStep1Submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmittedStep1(true);
    setWizardError('');
    setWizardNotice('');

    const currentErrors = validateStep1(step1Form, Boolean(editingConnectorId));
    const orderedKeys: Array<{
      key: keyof Step1FormState;
      ref: { current: HTMLInputElement | null };
      label: string;
    }> = [
      { key: 'slug', ref: slugRef, label: 'Mã định danh (slug)' },
      { key: 'displayName', ref: displayNameRef, label: 'Tên hiển thị' },
      { key: 'targetUrl', ref: targetUrlRef, label: 'URL đích' },
      { key: 'headerName', ref: headerNameRef, label: 'Tên header xác thực' },
      { key: 'paramName', ref: paramNameRef, label: 'Tên tham số query' },
      { key: 'basicUsername', ref: basicUsernameRef, label: 'Tên đăng nhập Basic Auth' },
      { key: 'authorizationUrl', ref: authorizationUrlRef, label: 'Authorization URL' },
      { key: 'tokenUrl', ref: tokenUrlRef, label: 'Token URL' },
      { key: 'clientId', ref: clientIdRef, label: 'Client ID' },
      { key: 'expectedIssuer', ref: expectedIssuerRef, label: 'Expected Issuer' },
    ];

    const firstInvalid = orderedKeys.find((item) => Boolean(currentErrors[item.key]));
    if (firstInvalid) {
      firstInvalid.ref.current?.focus();
      setLiveAnnouncement(`${firstInvalid.label}: ${currentErrors[firstInvalid.key]}`);
      return;
    }

    const epoch = requestEpochRef.current;
    const controller = registerController();
    setWizardBusy(true);
    try {
      const authConfig = buildAuthConfig(step1Form);
      const keywords = parseKeywords(step1Form.keywordsText);
      const targetUrl = step1Form.targetUrl.trim();
      const effectiveOwnership: ExternalConnectorAuthOwnership =
        workspaceId === 'personal' ? 'shared' : step1Form.authOwnership;

      let savedConnector: ConnectorSummary | undefined;
      if (editingConnectorId) {
        const patch = buildStep1UpdatePatch(
          step1Form,
          editBaselineRef.current,
          workspaceId,
        );
        if (Object.keys(patch).length > 0) {
          const res = await apiClient.updateExternalConnector(
            editingConnectorId,
            patch,
            workspaceId,
            controller.signal,
          );
          if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
          savedConnector = res.connector;
          editBaselineRef.current = {
            ...step1Form,
            authOwnership: effectiveOwnership,
            initialSecret: '',
          };
          setConnectors((prev) =>
            prev.some((c) => c.id === savedConnector!.id)
              ? prev.map((c) => (c.id === savedConnector!.id ? savedConnector! : c))
              : [...prev, savedConnector!],
          );
        } else {
          savedConnector =
            (detail?.connector.id === editingConnectorId ? detail.connector : undefined) ??
            connectors.find((c) => c.id === editingConnectorId);
        }
      } else {
        const res = await apiClient.createExternalConnector(
          {
            slug: step1Form.slug.trim(),
            displayName: step1Form.displayName.trim(),
            description: step1Form.description.trim() || undefined,
            driverType: step1Form.driverType,
            ...(step1Form.driverType === 'mcp_http'
              ? { endpointUrl: targetUrl }
              : { baseUrl: targetUrl }),
            authType: step1Form.authType,
            authOwnership: effectiveOwnership,
            authConfig,
            keywords,
          },
          workspaceId,
          controller.signal,
        );
        if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
        savedConnector = res.connector;
        // Persist created connector identity immediately so retrying after a secret failure won't recreate
        editBaselineRef.current = {
          ...step1Form,
          authOwnership: effectiveOwnership,
          initialSecret: '',
        };
        setEditingConnectorId(savedConnector.id);
        setSelectedId(savedConnector.id);
        setPolicyDrafts({});
        clearCredentialInputs();
        setConnectors((prev) => {
          const exists = prev.some((c) => c.id === savedConnector!.id);
          return exists
            ? prev.map((c) => (c.id === savedConnector!.id ? savedConnector! : c))
            : [...prev, savedConnector!];
        });
      }

      if (!savedConnector || controller.signal.aborted || epoch !== requestEpochRef.current) {
        return;
      }

      // Save initial secret immediately when entered so MCP sync / OAuth start works seamlessly
      if (
        savedConnector.authType === 'oauth2_pkce' &&
        step1Form.tokenEndpointAuthMethod !== 'none' &&
        canManageShared &&
        step1Form.initialSecret.trim().length > 0
      ) {
        await apiClient.saveExternalConnectorCredential(
          savedConnector.id,
          {
            credentialKind: 'client_secret',
            secretPayload: { clientSecret: step1Form.initialSecret.trim() },
            expectedAuthConfigHash: savedConnector.authConfigHash,
            expectedAuthConfigVersion: savedConnector.authConfigVersion,
            expectedEndpointOrigin: savedConnector.endpointOrigin,
          },
          workspaceId,
          controller.signal,
        );
        if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
        setStep1Form((prev) => ({ ...prev, initialSecret: '' }));
        clearCredentialInputs();
      } else if (
        savedConnector.authType !== 'none' &&
        savedConnector.authType !== 'oauth2_pkce' &&
        step1Form.initialSecret.trim().length > 0
      ) {
        const credentialKind =
          savedConnector.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
        await apiClient.saveExternalConnectorCredential(
          savedConnector.id,
          {
            credentialKind,
            secretPayload: buildSecretPayload(
              savedConnector.authType,
              step1Form.initialSecret,
              step1Form.basicUsername.trim(),
            ),
            expectedAuthConfigHash: savedConnector.authConfigHash,
            expectedAuthConfigVersion: savedConnector.authConfigVersion,
            expectedEndpointOrigin: savedConnector.endpointOrigin,
          },
          workspaceId,
          controller.signal,
        );
        if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
        setStep1Form((prev) => ({ ...prev, initialSecret: '' }));
      }

      await loadDetail(savedConnector.id, workspaceId, epoch);
      if (epoch !== requestEpochRef.current) return;
      setWizardNotice('Đã lưu cấu hình nguồn kết nối.');
      setWizardStep(2);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setLiveAnnouncement(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setWizardBusy(false);
      }
    }
  };

  const targetConnectorId = editingConnectorId ?? selectedId;
  const matchingDetail =
    detail && detail.connector.id === targetConnectorId ? detail : null;
  const activeConnector =
    matchingDetail?.connector ??
    connectors.find((c) => c.id === targetConnectorId) ??
    null;

  const handleSelectConnector = (connectorId: string) => {
    if (connectorId !== selectedId) {
      detailControllerRef.current?.abort();
      detailControllerRef.current = null;
      detailEpochRef.current += 1;
      setSelectedId(connectorId);
      clearSelectedConnectorState();
    }
    void loadDetail(connectorId, workspaceId, requestEpochRef.current);
  };

  const handleSyncMcp = async () => {
    if (!activeConnector || !canManageShared) return;
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setWizardBusy(true);
    setBusyAction('sync');
    setWizardError('');
    setBannerError('');
    try {
      const res = await apiClient.syncExternalConnector(
        activeConnector.id,
        {
          expectedPolicyVersion: activeConnector.policyVersion,
          expectedAuthConfigVersion: activeConnector.authConfigVersion,
          expectedSyncEpoch: activeConnector.syncEpoch ?? null,
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setSyncTruncationWarning(Boolean(res.truncated));
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              connector: {
                ...prev.connector,
                policyVersion: res.policyVersion,
                syncEpoch: res.syncEpoch,
              },
              tools: res.tools,
            }
          : prev,
      );
      setConnectors((prev) =>
        prev.map((c) =>
          c.id === activeConnector.id
            ? { ...c, policyVersion: res.policyVersion, syncEpoch: res.syncEpoch }
            : c,
        ),
      );
      syncPolicyDraftsFromTools(activeConnector.id, res.tools);
      const notice =
        res.rugPulledTools.length > 0
          ? `Đã đồng bộ ${res.tools.length} công cụ; phát hiện ${res.rugPulledTools.length} công cụ thay đổi định nghĩa cần duyệt lại.`
          : `Đã đồng bộ ${res.tools.length} công cụ từ máy chủ MCP.`;
      setWizardNotice(notice);
      setBannerNotice(notice);
      await loadDetail(activeConnector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setBannerError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setWizardBusy(false);
        setBusyAction(null);
      }
    }
  };

  const handleImportOpenApi = async () => {
    if (!activeConnector || !canManageShared) return;
    if (!specText.trim()) {
      const msg = 'Vui lòng dán nội dung hoặc chọn tệp đặc tả OpenAPI 3.x (JSON/YAML).';
      setWizardError(msg);
      setLiveAnnouncement(msg);
      return;
    }
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setWizardBusy(true);
    setBusyAction('import');
    setWizardError('');
    setBannerError('');
    try {
      const res = await apiClient.importExternalConnectorSpec(
        activeConnector.id,
        {
          specText,
          expectedPolicyVersion: activeConnector.policyVersion,
          expectedAuthConfigVersion: activeConnector.authConfigVersion,
          expectedSyncEpoch: activeConnector.syncEpoch ?? null,
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setSyncTruncationWarning(Boolean(res.truncated));
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              connector: {
                ...prev.connector,
                policyVersion: res.policyVersion,
                syncEpoch: res.syncEpoch,
                specSha256: res.specSha256,
              },
              tools: res.tools,
            }
          : prev,
      );
      setConnectors((prev) =>
        prev.map((c) =>
          c.id === activeConnector.id
            ? {
                ...c,
                policyVersion: res.policyVersion,
                syncEpoch: res.syncEpoch,
                specSha256: res.specSha256,
              }
            : c,
        ),
      );
      syncPolicyDraftsFromTools(activeConnector.id, res.tools);
      const notice = `Đã nhập đặc tả OpenAPI (${res.tools.length} công cụ).`;
      setWizardNotice(notice);
      setBannerNotice(notice);
      await loadDetail(activeConnector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setBannerError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setWizardBusy(false);
        setBusyAction(null);
      }
    }
  };

  const handleApproveTool = async (tool: ExternalConnectorToolDto) => {
    if (!activeConnector || !canManageShared) return;
    if (tool.discoveryStatus === 'disappeared') return;

    const draftKey = policyDraftKey(activeConnector.id, tool.toolKey);
    const draft = policyDrafts[draftKey] ?? initPolicyDraft(tool);
    if (isOpenApiPostTool(activeConnector, tool) && draft.sideEffect === 'read' && !draft.allowPostRead) {
      const msg = 'Thao tác POST cần tích chọn "Cho phép coi POST là thao tác Đọc" trước khi duyệt.';
      setWizardError(msg);
      setBannerError(msg);
      setLiveAnnouncement(msg);
      return;
    }

    const parsedAllowlist = parseAllowlistsText(draft.allowlistText);
    if (!parsedAllowlist.ok) {
      setPolicyDrafts((prev) => ({
        ...prev,
        [draftKey]: { ...draft, allowlistError: parsedAllowlist.error },
      }));
      setLiveAnnouncement(parsedAllowlist.error);
      return;
    }

    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyToolKey(tool.toolKey);
    setWizardError('');
    setBannerError('');
    try {
      const isPostRead = isOpenApiPostTool(activeConnector, tool) && draft.sideEffect === 'read';
      const res = await apiClient.updateExternalToolPolicy(
        activeConnector.id,
        tool.toolKey,
        {
          policyStatus: 'enabled',
          expectedDefinitionHash: tool.definitionHash,
          expectedPolicyVersion: activeConnector.policyVersion,
          sideEffect: draft.sideEffect,
          riskLevel: draft.riskLevel,
          ...(isPostRead ? { allowPostRead: true } : {}),
          ...(parsedAllowlist.value ? { paramAllowlists: parsedAllowlist.value } : {}),
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;

      setDetail((prev) =>
        prev
          ? {
              ...prev,
              connector: { ...prev.connector, policyVersion: res.policyVersion },
              tools: prev.tools.map((t) =>
                t.toolKey === tool.toolKey ? res.tool : t,
              ),
            }
          : prev,
      );
      setConnectors((prev) =>
        prev.map((c) =>
          c.id === activeConnector.id ? { ...c, policyVersion: res.policyVersion } : c,
        ),
      );
      setWizardNotice(`Đã duyệt và bật công cụ ${tool.toolKey}.`);
      setBannerNotice(`Đã duyệt và bật công cụ ${tool.toolKey}.`);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setBannerError(msg);
      if (getErrorCode(err) === 'POLICY_VERSION_CONFLICT') {
        void loadDetail(activeConnector.id, workspaceId, epoch);
      }
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyToolKey(null);
      }
    }
  };

  const handleDisableTool = async (tool: ExternalConnectorToolDto) => {
    if (!activeConnector || !canManageShared) return;
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyToolKey(tool.toolKey);
    setWizardError('');
    setBannerError('');
    try {
      const res = await apiClient.updateExternalToolPolicy(
        activeConnector.id,
        tool.toolKey,
        {
          policyStatus: 'disabled',
          expectedPolicyVersion: activeConnector.policyVersion,
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;

      setDetail((prev) =>
        prev
          ? {
              ...prev,
              connector: { ...prev.connector, policyVersion: res.policyVersion },
              tools: prev.tools.map((t) =>
                t.toolKey === tool.toolKey ? res.tool : t,
              ),
            }
          : prev,
      );
      setConnectors((prev) =>
        prev.map((c) =>
          c.id === activeConnector.id ? { ...c, policyVersion: res.policyVersion } : c,
        ),
      );
      const draftKey = policyDraftKey(activeConnector.id, tool.toolKey);
      setPolicyDrafts((prev) => ({
        ...prev,
        [draftKey]: initPolicyDraft(res.tool),
      }));
      setWizardNotice(`Đã tắt công cụ ${tool.toolKey}.`);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setBannerError(msg);
      if (getErrorCode(err) === 'POLICY_VERSION_CONFLICT') {
        void loadDetail(activeConnector.id, workspaceId, epoch);
      }
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyToolKey(null);
      }
    }
  };

  const handleToggleConnectorStatus = async (connector: ConnectorSummary) => {
    if (!canManageShared) return;
    const nextStatus = connector.status === 'active' ? 'paused' : 'active';
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('status');
    setWizardError('');
    setBannerError('');
    try {
      const res = await apiClient.updateExternalConnector(
        connector.id,
        { status: nextStatus },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setConnectors((prev) =>
        prev.map((c) => (c.id === connector.id ? res.connector : c)),
      );
      setDetail((prev) =>
        prev && prev.connector.id === connector.id
          ? { ...prev, connector: res.connector }
          : prev,
      );
      const msg =
        nextStatus === 'active'
          ? 'Đã bật trạng thái hoạt động cho kết nối.'
          : 'Đã tạm dừng kết nối.';
      setWizardNotice(msg);
      setBannerNotice(msg);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setWizardError(msg);
      setBannerError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveCredential = async (params: {
    connector: ConnectorSummary;
    credentialKind: 'shared_secret' | 'member_grant';
    secret: string;
    username?: string;
    isReconnect?: boolean;
  }) => {
    const failCredentialValidation = (msg: string) => {
      setBannerError(msg);
      setWizardError(msg);
      setLiveAnnouncement(msg);
    };

    const resolvedUsername =
      params.connector.authType === 'basic'
        ? params.username && params.username.length > 0
          ? params.username.trim()
          : typeof params.connector.authConfig?.username === 'string'
            ? params.connector.authConfig.username.trim()
            : ''
        : '';

    if (params.connector.authType === 'basic') {
      if (!resolvedUsername) {
        failCredentialValidation('Tên đăng nhập Basic Auth là bắt buộc.');
        return;
      }
      if (resolvedUsername.includes(':')) {
        failCredentialValidation(
          'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).',
        );
        return;
      }
    }

    if (!params.secret.trim()) {
      failCredentialValidation('Vui lòng nhập giá trị khoá bí mật trước khi lưu.');
      return;
    }
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('credential');
    setBannerError('');
    setWizardError('');
    try {
      await apiClient.saveExternalConnectorCredential(
        params.connector.id,
        {
          credentialKind: params.credentialKind,
          secretPayload: buildSecretPayload(
            params.connector.authType,
            params.secret,
            resolvedUsername,
          ),
          expectedAuthConfigHash: params.connector.authConfigHash,
          expectedAuthConfigVersion: params.connector.authConfigVersion,
          expectedEndpointOrigin: params.connector.endpointOrigin,
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setReconnectOpen(false);
      setReconnectSecret('');
      setReconnectUsername('');
      setMemberSecret('');
      setMemberUsername('');
      const msg = params.isReconnect
        ? 'Đã kết nối lại thông tin xác thực.'
        : 'Đã lưu thông tin xác thực thành công.';
      setBannerNotice(msg);
      setWizardNotice(msg);
      await loadDetail(params.connector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setBannerError(msg);
      setWizardError(msg);
      if (getErrorCode(err) === 'CONNECTOR_CONFIG_CHANGED') {
        void loadConnectors(workspaceId, params.connector.id);
      }
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDeleteCredential = async (
    connector: ConnectorSummary,
    credentialKind: 'shared_secret' | 'member_grant',
  ) => {
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('credential_delete');
    setBannerError('');
    setWizardError('');
    try {
      await apiClient.deleteExternalConnectorCredential(
        connector.id,
        { credentialKind },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      const msg = 'Đã ngắt kết nối thông tin xác thực.';
      setBannerNotice(msg);
      setWizardNotice(msg);
      await loadDetail(connector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setBannerError(msg);
      setWizardError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveClientSecret = async (connector: ConnectorSummary) => {
    if (!canManageShared) return;
    const trimmed = clientSecretInput.trim();
    if (!trimmed) {
      const msg = 'Vui lòng nhập Client Secret trước khi lưu.';
      setBannerError(msg);
      setWizardError(msg);
      setLiveAnnouncement(msg);
      return;
    }
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('client_secret');
    setBannerError('');
    setWizardError('');
    try {
      await apiClient.saveExternalConnectorCredential(
        connector.id,
        {
          credentialKind: 'client_secret',
          secretPayload: { clientSecret: trimmed },
          expectedAuthConfigHash: connector.authConfigHash,
          expectedAuthConfigVersion: connector.authConfigVersion,
          expectedEndpointOrigin: connector.endpointOrigin,
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setClientSecretInput('');
      const msg = 'Đã lưu Client Secret thành công.';
      setBannerNotice(msg);
      setWizardNotice(msg);
      await loadDetail(connector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setBannerError(msg);
      setWizardError(msg);
      if (getErrorCode(err) === 'CONNECTOR_CONFIG_CHANGED') {
        void loadConnectors(workspaceId, connector.id);
      }
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDeleteClientSecret = async (connector: ConnectorSummary) => {
    if (!canManageShared) return;
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('client_secret_delete');
    setBannerError('');
    setWizardError('');
    try {
      await apiClient.deleteExternalConnectorCredential(
        connector.id,
        { credentialKind: 'client_secret' },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      setClientSecretInput('');
      const msg = 'Đã xoá Client Secret.';
      setBannerNotice(msg);
      setWizardNotice(msg);
      await loadDetail(connector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setBannerError(msg);
      setWizardError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDisconnectOAuthGrant = async (connector: ConnectorSummary) => {
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('oauth_disconnect');
    setBannerError('');
    setWizardError('');
    try {
      // Omit credentialKind so the backend disconnects only the user/shared OAuth grant while keeping client_secret intact.
      await apiClient.deleteExternalConnectorCredential(
        connector.id,
        undefined,
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      const msg = 'Đã ngắt kết nối OAuth 2.0.';
      setBannerNotice(msg);
      setWizardNotice(msg);
      await loadDetail(connector.id, workspaceId, epoch);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setBannerError(msg);
      setWizardError(msg);
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const resolvedOAuthConfirmConnector = oauthConfirmConnector
    ? matchingDetail?.connector.id === oauthConfirmConnector.id
      ? matchingDetail.connector
      : (connectors.find((c) => c.id === oauthConfirmConnector.id) ?? oauthConfirmConnector)
    : null;

  const handleConfirmStartOAuth = async () => {
    const connector = resolvedOAuthConfirmConnector;
    const oauthMeta = connector?.authSummary?.oauthMeta;
    if (!connector || !oauthMeta) return;

    const epoch = requestEpochRef.current;
    oauthStartControllerRef.current?.abort();
    const controller = registerController();
    oauthStartControllerRef.current = controller;
    setBusyAction('oauth_start');
    setOAuthStartError('');
    setBannerError('');
    setWizardError('');
    try {
      const res = await apiClient.startExternalConnectorOAuth(
        connector.id,
        {
          confirmedHosts: {
            authorizeHost: oauthMeta.authorizeHost,
            tokenHost: oauthMeta.tokenHost,
            resourceHost: oauthMeta.resourceHost,
          },
          returnTo: '/settings#external-connectors',
        },
        workspaceId,
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      redirectToExternalOAuth(res.authorizationUrl);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      const msg = mapExternalError(err);
      setOAuthStartError(msg);
      setLiveAnnouncement(msg);
      if (getErrorCode(err) === 'OAUTH_HOSTS_NOT_CONFIRMED') {
        void loadDetail(connector.id, workspaceId, epoch);
      }
    } finally {
      if (oauthStartControllerRef.current === controller) {
        oauthStartControllerRef.current = null;
      }
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleCopyRedirectUri = (uri: string) => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const markCopied = () => {
      setCopiedRedirectUri(true);
      setLiveAnnouncement('Đã sao chép URL Callback.');
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedRedirectUri(false);
        copyTimerRef.current = null;
      }, 2000);
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(uri).then(markCopied).catch(() => {});
    }
  };

  const handleConfirmDeleteConnector = async () => {
    if (!deleteTarget || !canManageShared) return;
    const targetId = deleteTarget.id;
    const epoch = requestEpochRef.current;
    const controller = registerController();
    setBusyAction('delete');
    setBannerError('');
    try {
      await apiClient.deleteExternalConnector(targetId, workspaceId, controller.signal);
      if (controller.signal.aborted || epoch !== requestEpochRef.current) return;
      detailControllerRef.current?.abort();
      detailControllerRef.current = null;
      detailEpochRef.current += 1;
      clearSelectedConnectorState();
      setDeleteTarget(null);
      setBannerNotice(`Đã xoá kết nối ${deleteTarget.displayName}.`);
      await loadConnectors(workspaceId);
    } catch (err) {
      if (isAbortError(err) || epoch !== requestEpochRef.current) return;
      setBannerError(mapExternalError(err));
    } finally {
      releaseController(controller);
      if (epoch === requestEpochRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSpecFileUpload = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setSpecText(text);
    setWizardNotice(`Đã nạp tệp đặc tả ${file.name}.`);
  };

  if (stubbedUnavailable) {
    return null;
  }

  const tools = matchingDetail?.tools ?? [];
  const credentials = matchingDetail?.credentials ?? [];
  const reapprovalTools = tools.filter((t) => t.policyStatus === 'needs_reapproval');
  const disappearedTools = tools.filter((t) => t.discoveryStatus === 'disappeared');
  const enabledTools = tools.filter(
    (t) => t.policyStatus === 'enabled' && t.discoveryStatus === 'present',
  );
  const activeCredentialKind: 'shared_secret' | 'member_grant' =
    activeConnector?.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';

  const activeCredentialRecord = credentials.find(
    (c) => c.credentialKind === activeCredentialKind,
  );

  const reconnectCreds = credentials.filter(
    (c) =>
      c.status === 'reconnect_required' &&
      (activeConnector?.authType !== 'oauth2_pkce' ||
        c.credentialKind === activeCredentialKind),
  );

  const isOrgMemberPerMember =
    !canManageShared &&
    activeConnector !== null &&
    activeConnector.authOwnership === 'per_member' &&
    activeConnector.authType !== 'none';

  const canEditActiveCredential =
    activeConnector !== null &&
    activeConnector.authType !== 'none' &&
    (canManageShared || activeConnector.authOwnership === 'per_member');

  const wizardTitleId = `${uid}-wizard-title`;
  const deleteTitleId = `${uid}-delete-title`;
  const oauthConfirmTitleId = `${uid}-oauth-confirm-title`;
  const sectionHeadingId = `${uid}-heading`;

  const renderOAuthAuthSection = (connector: ConnectorSummary, prefix: 'detail' | 'step3') => {
    const meta = connector.authSummary?.oauthMeta;
    const requiresClientSecret = meta
      ? meta.requiresClientSecret
      : connector.authConfig?.tokenEndpointAuthMethod !== 'none';
    const hasClientSecret = canManageShared ? meta?.hasClientSecret === true : undefined;
    const isOAuthAvailable = oauthEnabled || Boolean(connector.authSummary?.oauthEnabled);
    const missingAdminClientSecret =
      canManageShared && requiresClientSecret && hasClientSecret === false;
    const canStartOAuth =
      isOAuthAvailable &&
      connector.status === 'active' &&
      Boolean(meta) &&
      !missingAdminClientSecret;
    const isConnected = activeCredentialRecord?.status === 'active';
    const needsReconnect = activeCredentialRecord?.status === 'reconnect_required';

    return (
      <div className="space-y-3">
        {canManageShared && meta?.redirectUri ? (
          <OAuthRedirectUriBlock
            oauthMeta={meta}
            copied={copiedRedirectUri}
            onCopy={handleCopyRedirectUri}
          />
        ) : null}

        {canManageShared && requiresClientSecret ? (
          <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-3.5 space-y-2.5 bg-[#FFFFFF] dark:bg-[#1A1614]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                Client Secret (Ứng dụng OAuth2)
              </span>
              {hasClientSecret ? (
                <span className="ext-pill ext-pill-positive">Client Secret: Đã lưu</span>
              ) : (
                <span className="ext-pill ext-pill-warning">Chưa lưu Client Secret</span>
              )}
            </div>
            <form
              className="flex flex-wrap items-end gap-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveClientSecret(connector);
              }}
            >
              <div className="min-w-[200px] flex-1">
                <label
                  htmlFor={`${uid}-${prefix}-client-secret`}
                  className="ext-field-label"
                >
                  Client Secret
                </label>
                <input
                  id={`${uid}-${prefix}-client-secret`}
                  type="password"
                  value={clientSecretInput}
                  onChange={(e) => setClientSecretInput(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    hasClientSecret
                      ? 'Đã lưu · nhập lại để thay đổi'
                      : 'Nhập Client Secret từ nhà cung cấp OAuth2'
                  }
                  className="ext-field-input"
                />
              </div>
              <button
                type="submit"
                disabled={Boolean(busyAction)}
                className="ps-btn text-xs"
              >
                {busyAction === 'client_secret' ? 'Đang lưu...' : 'Lưu Client Secret'}
              </button>
              {hasClientSecret ? (
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  className="ps-btn-quiet ps-btn-danger text-xs"
                  onClick={() => void handleDeleteClientSecret(connector)}
                >
                  Xoá Client Secret
                </button>
              ) : null}
            </form>
          </div>
        ) : null}

        {canManageShared || connector.authOwnership === 'per_member' ? (
          <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-3.5 space-y-2.5 bg-[#FFFFFF] dark:bg-[#1A1614]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                  {connector.authOwnership === 'per_member'
                    ? 'Kết nối OAuth2 cá nhân'
                    : 'Kết nối OAuth2 dùng chung'}
                </h4>
                <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                  {`Kiểu xác thực: OAuth 2.0 + PKCE · Đích gắn khoá: ${connector.endpointOrigin}`}
                </p>
              </div>
              {activeCredentialRecord ? (
                <span
                  className={`ext-pill ext-pill-${credentialBadgeMeta(activeCredentialRecord.status).tone}`}
                >
                  {`${credentialBadgeMeta(activeCredentialRecord.status).label} (v${activeCredentialRecord.identityVersion})`}
                </span>
              ) : (
                <span className="ext-pill ext-pill-neutral">Chưa kết nối OAuth2</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!canStartOAuth || Boolean(busyAction)}
                className="ps-btn text-xs"
                onClick={() => openOAuthConfirmModal(connector)}
              >
                {isConnected || needsReconnect ? 'Kết nối lại OAuth2' : 'Kết nối OAuth2'}
              </button>
              {isConnected ? (
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  className="ps-btn-quiet ps-btn-danger text-xs"
                  onClick={() => void handleDisconnectOAuthGrant(connector)}
                >
                  Ngắt kết nối
                </button>
              ) : null}
            </div>

            {!isOAuthAvailable ? (
              <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                Tính năng OAuth 2.0 cho kết nối mở rộng hiện đang tắt trên máy chủ.
              </p>
            ) : missingAdminClientSecret ? (
              <p className="text-xs text-[#92400E] dark:text-[#FCD34D]">
                Cần lưu Client Secret ở mục trên trước khi kết nối OAuth2.
              </p>
            ) : connector.status !== 'active' ? (
              <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                Hãy kích hoạt lại kết nối trước khi bắt đầu OAuth2.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
            Kết nối OAuth2 dùng chung do quản trị viên tổ chức quản lý.
          </p>
        )}
      </div>
    );
  };

  return (
    <section
      id="external-connectors"
      data-testid="external-connectors-section"
      aria-labelledby={sectionHeadingId}
      className="mt-12 space-y-5"
    >
      <div className="ps-sectionhead">
        <div>
          <h2 id={sectionHeadingId}>Kết nối mở rộng (MCP &amp; OpenAPI)</h2>
          <p className="ps-note mt-0.5">
            Kết nối máy chủ MCP Streamable HTTP hoặc REST API theo đặc tả OpenAPI 3.x với chính sách kiểm duyệt từng công cụ.
          </p>
        </div>
        {canManageShared && !featureDisabled ? (
          <button
            type="button"
            className="ps-btn"
            onClick={openCreateWizard}
          >
            + Thêm kết nối mở rộng
          </button>
        ) : null}
      </div>

      {!wizardOpen && !deleteTarget && !oauthConfirmConnector ? (
        <div aria-live="polite" className="sr-only">
          {liveAnnouncement}
        </div>
      ) : null}

      {featureDisabled ? (
        <div
          data-testid="external-connectors-disabled"
          className="ps-panel p-4 flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm text-[#51463E] dark:text-[#D7CEC4]">
            Tính năng kết nối mở rộng (MCP &amp; OpenAPI) hiện đang tắt trên máy chủ.
          </p>
          <span className="ext-pill ext-pill-neutral">Đang tắt</span>
        </div>
      ) : (
        <>
          {loadingList ? (
            <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
              Đang tải kết nối mở rộng...
            </p>
          ) : null}

          {bannerError ? (
            <div role="alert" className="ext-banner ext-banner-danger">
              {bannerError}
            </div>
          ) : null}

          {bannerNotice ? (
            <div className="ext-banner ext-banner-info">
              {bannerNotice}
            </div>
          ) : null}

          {!loadingList && connectors.length === 0 ? (
            <div className="ps-panel p-5 text-sm text-[#51463E] dark:text-[#D7CEC4]">
              {canManageShared
                ? 'Chưa có kết nối mở rộng nào trong không gian này. Bấm "+ Thêm kết nối mở rộng" để bắt đầu.'
                : 'Chưa có kết nối mở rộng nào được quản trị viên thiết lập trong không gian này.'}
            </div>
          ) : null}

          {connectors.length > 0 ? (
            <div className="ps-cardgrid" role="list" aria-label="Danh sách kết nối mở rộng">
              {connectors.map((conn) => {
                const isSelected = conn.id === activeConnector?.id;
                const targetDisplay =
                  conn.authSummary?.targetUrl ??
                  conn.endpointUrl ??
                  conn.baseUrl ??
                  conn.endpointOrigin;
                return (
                  <article
                    key={conn.id}
                    role="listitem"
                    className={`ps-panel p-4 flex flex-col justify-between gap-3 ${
                      isSelected ? 'ext-card-selected' : ''
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h3 className="font-sans font-semibold text-base text-[#1a0e08] dark:text-[#F3EEE8]">
                            {conn.displayName}
                          </h3>
                          <p className="font-mono text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                            {conn.slug}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="ext-pill ext-pill-neutral">
                            {conn.driverType === 'mcp_http' ? 'MCP HTTP' : 'OpenAPI REST'}
                          </span>
                          <span
                            className={`ps-status ${
                              conn.status === 'active'
                                ? 'ps-status-connected'
                                : conn.status === 'paused'
                                  ? 'ps-status-warning'
                                  : 'ps-status-error'
                            }`}
                          >
                            {conn.status === 'active'
                              ? 'Hoạt động'
                              : conn.status === 'paused'
                                ? 'Tạm dừng'
                                : 'Lỗi'}
                          </span>
                        </div>
                      </div>

                      <p className="font-mono text-xs text-[#51463E] dark:text-[#D7CEC4] break-all">
                        {targetDisplay}
                      </p>

                      <div className="flex flex-wrap items-center gap-2 text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                        <span>{`Xác thực: ${authTypeLabel(conn.authType)}`}</span>
                        <span>·</span>
                        <span>
                          {conn.authOwnership === 'per_member'
                            ? 'Khoá riêng từng thành viên'
                            : 'Khoá dùng chung'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E3DACE] dark:border-[#2A231E]">
                      <span className="ext-tabular text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                        {`Policy v${conn.policyVersion}`}
                      </span>
                      <button
                        type="button"
                        className="ps-btn-quiet text-xs"
                        onClick={() => handleSelectConnector(conn.id)}
                      >
                        {isSelected ? 'Đang xem chi tiết' : 'Xem chi tiết'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : null}

          {activeConnector ? (
            <div
              data-testid="external-connector-detail"
              className="ps-panel p-5 space-y-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E3DACE] dark:border-[#2A231E] pb-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-lg font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                      {activeConnector.displayName}
                    </h3>
                    <span className="ext-pill ext-pill-neutral font-mono">
                      {activeConnector.slug}
                    </span>
                    <span className="ext-pill ext-pill-positive ext-tabular">
                      {`${enabledTools.length} công cụ đang bật`}
                    </span>
                  </div>
                  <p className="font-mono text-xs text-[#51463E] dark:text-[#D7CEC4]">
                    {activeConnector.endpointOrigin}
                  </p>
                </div>

                {canManageShared ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="ps-btn-quiet text-xs"
                      disabled={Boolean(busyAction)}
                      onClick={() => openEditWizard(activeConnector, 2)}
                    >
                      Đồng bộ &amp; Duyệt Policy
                    </button>
                    <button
                      type="button"
                      className="ps-btn-quiet text-xs"
                      disabled={Boolean(busyAction)}
                      onClick={() => openEditWizard(activeConnector, 1)}
                    >
                      Chỉnh sửa cấu hình
                    </button>
                    <button
                      type="button"
                      className="ps-btn-quiet text-xs"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleToggleConnectorStatus(activeConnector)}
                    >
                      {activeConnector.status === 'active' ? 'Tạm dừng' : 'Kích hoạt lại'}
                    </button>
                    <button
                      type="button"
                      className="ps-btn-quiet ps-btn-danger text-xs"
                      disabled={Boolean(busyAction)}
                      onClick={() => {
                        deleteOpenerRef.current =
                          document.activeElement as HTMLElement | null;
                        setDeleteTarget(activeConnector);
                      }}
                    >
                      Xoá kết nối
                    </button>
                  </div>
                ) : null}
              </div>

              {loadingDetail ? (
                <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                  Đang tải chi tiết kết nối...
                </p>
              ) : null}

              <ReapprovalAlertBanner
                count={reapprovalTools.length}
                onOpenWizard={
                  canManageShared ? () => openEditWizard(activeConnector, 2) : undefined
                }
              />

              <DisappearedToolsBanner count={disappearedTools.length} />

              {reconnectCreds.length > 0 ? (
                <div className="ext-banner ext-banner-danger space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <strong>Cần kết nối lại thông tin xác thực</strong>
                      <p className="text-xs mt-0.5">
                        Khoá đã bị vô hiệu hoá do địa chỉ đích hoặc cấu hình xác thực thay đổi.
                      </p>
                    </div>
                    {canEditActiveCredential ? (
                      activeConnector.authType === 'oauth2_pkce' ? (
                        <button
                          type="button"
                          className="ps-btn text-xs"
                          disabled={
                            !(oauthEnabled || Boolean(activeConnector.authSummary?.oauthEnabled)) ||
                            activeConnector.status !== 'active' ||
                            !activeConnector.authSummary?.oauthMeta ||
                            (canManageShared &&
                              activeConnector.authSummary.oauthMeta.requiresClientSecret &&
                              activeConnector.authSummary.oauthMeta.hasClientSecret === false) ||
                            Boolean(busyAction)
                          }
                          onClick={() => openOAuthConfirmModal(activeConnector)}
                        >
                          Kết nối lại OAuth2
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ps-btn text-xs"
                          onClick={() => setReconnectOpen((open) => !open)}
                        >
                          Kết nối lại ngay
                        </button>
                      )
                    ) : null}
                  </div>

                  {reconnectOpen &&
                  canEditActiveCredential &&
                  activeConnector.authType !== 'oauth2_pkce' ? (
                    <form
                      className="space-y-3 pt-2 border-t border-[#FECACA] dark:border-[#7F1D1D]"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveCredential({
                          connector: activeConnector,
                          credentialKind: activeCredentialKind,
                          secret: reconnectSecret,
                          username: reconnectUsername,
                          isReconnect: true,
                        });
                      }}
                    >
                      {activeConnector.authType === 'basic' ? (
                        <div>
                          <label
                            htmlFor={`${uid}-reconnect-user`}
                            className="ext-field-label"
                          >
                            Tên đăng nhập Basic Auth mới
                          </label>
                          <input
                            id={`${uid}-reconnect-user`}
                            type="text"
                            value={reconnectUsername}
                            onChange={(e) => setReconnectUsername(e.target.value)}
                            placeholder={
                              typeof activeConnector.authConfig?.username === 'string'
                                ? activeConnector.authConfig.username
                                : 'username'
                            }
                            className="ext-field-input"
                          />
                        </div>
                      ) : null}
                      <div>
                        <label
                          htmlFor={`${uid}-reconnect-secret`}
                          className="ext-field-label"
                        >
                          {`${secretFieldLabel(activeConnector.authType)} mới`}
                        </label>
                        <input
                          id={`${uid}-reconnect-secret`}
                          type="password"
                          value={reconnectSecret}
                          onChange={(e) => setReconnectSecret(e.target.value)}
                          autoComplete="off"
                          placeholder="Nhập khoá mới"
                          className="ext-field-input"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="submit"
                          disabled={busyAction === 'credential'}
                          className="ps-btn text-xs"
                        >
                          {busyAction === 'credential'
                            ? 'Đang lưu...'
                            : 'Lưu khoá kết nối lại'}
                        </button>
                        <button
                          type="button"
                          className="ps-btn-quiet text-xs"
                          onClick={() => setReconnectOpen(false)}
                        >
                          Hủy
                        </button>
                      </div>
                    </form>
                  ) : null}
                </div>
              ) : null}

              {/* Credential status & member_grant / OAuth2 panel */}
              {activeConnector.authType === 'oauth2_pkce' ? (
                <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-4 space-y-3 bg-[#F8F4EE]/60 dark:bg-[#131010]">
                  {renderOAuthAuthSection(activeConnector, 'detail')}
                </div>
              ) : (
                <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-4 space-y-3 bg-[#F8F4EE]/60 dark:bg-[#131010]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                        {activeConnector.authOwnership === 'per_member'
                          ? 'Khoá xác thực cá nhân (member_grant)'
                          : 'Thông tin xác thực kết nối'}
                      </h4>
                      <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                        {activeConnector.authType === 'none'
                          ? 'Kết nối công khai không sử dụng khoá xác thực.'
                          : `Kiểu xác thực: ${authTypeLabel(activeConnector.authType)} · Đích gắn khoá: ${activeConnector.endpointOrigin}`}
                      </p>
                    </div>
                    {activeCredentialRecord ? (
                      <span
                        className={`ext-pill ext-pill-${credentialBadgeMeta(activeCredentialRecord.status).tone}`}
                      >
                        {`${credentialBadgeMeta(activeCredentialRecord.status).label} (v${activeCredentialRecord.identityVersion})`}
                      </span>
                    ) : activeConnector.authType !== 'none' ? (
                      <span className="ext-pill ext-pill-neutral">Chưa gắn khoá</span>
                    ) : null}
                  </div>

                  {isOrgMemberPerMember ||
                  (canManageShared && activeConnector.authType !== 'none') ? (
                    <form
                      className="flex flex-wrap items-end gap-3"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveCredential({
                          connector: activeConnector,
                          credentialKind: activeCredentialKind,
                          secret: memberSecret,
                          username: memberUsername,
                        });
                      }}
                    >
                      {activeConnector.authType === 'basic' ? (
                        <div className="min-w-[180px] flex-1">
                          <label
                            htmlFor={`${uid}-member-user`}
                            className="ext-field-label"
                          >
                            {isOrgMemberPerMember
                              ? 'Tên đăng nhập cá nhân'
                              : 'Tên đăng nhập Basic Auth'}
                          </label>
                          <input
                            id={`${uid}-member-user`}
                            type="text"
                            value={memberUsername}
                            onChange={(e) => setMemberUsername(e.target.value)}
                            placeholder={
                              typeof activeConnector.authConfig?.username === 'string'
                                ? activeConnector.authConfig.username
                                : 'username'
                            }
                            className="ext-field-input"
                          />
                        </div>
                      ) : null}
                      <div className="min-w-[220px] flex-1">
                        <label
                          htmlFor={`${uid}-member-secret`}
                          className="ext-field-label"
                        >
                          {activeConnector.authOwnership === 'per_member'
                            ? `Khoá cá nhân (${secretFieldLabel(activeConnector.authType)})`
                            : secretFieldLabel(activeConnector.authType)}
                        </label>
                        <input
                          id={`${uid}-member-secret`}
                          type="password"
                          value={memberSecret}
                          onChange={(e) => setMemberSecret(e.target.value)}
                          autoComplete="off"
                          placeholder={
                            activeCredentialRecord?.status === 'active'
                              ? 'Đã lưu · nhập lại để thay đổi'
                              : 'Nhập khoá xác thực'
                          }
                          className="ext-field-input"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={Boolean(busyAction)}
                        className="ps-btn text-xs"
                      >
                        {activeConnector.authOwnership === 'per_member'
                          ? 'Lưu khoá cá nhân'
                          : 'Lưu khoá'}
                      </button>
                      {activeCredentialRecord &&
                      activeCredentialRecord.status === 'active' ? (
                        <button
                          type="button"
                          disabled={Boolean(busyAction)}
                          className="ps-btn-quiet ps-btn-danger text-xs"
                          onClick={() =>
                            void handleDeleteCredential(
                              activeConnector,
                              activeCredentialKind,
                            )
                          }
                        >
                          Ngắt kết nối khoá
                        </button>
                      ) : null}
                    </form>
                  ) : !canManageShared && activeConnector.authType !== 'none' ? (
                    <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A]">
                      Khoá dùng chung do quản trị viên tổ chức quản lý.
                    </p>
                  ) : null}
                </div>
              )}

              {/* Detail Policy Table (hidden while Wizard open to avoid duplicate controls in accessibility tree) */}
              {!wizardOpen ? (
                <PolicyReviewTable
                  connector={activeConnector}
                  tools={tools}
                  drafts={policyDrafts}
                  canManageShared={canManageShared}
                  busyToolKey={busyToolKey}
                  captionId={`${uid}-detail-policy-caption`}
                  prefixId={`${uid}-detail`}
                  onDraftChange={(toolKey, next) =>
                    setPolicyDrafts((prev) => ({
                      ...prev,
                      [policyDraftKey(activeConnector.id, toolKey)]: next,
                    }))
                  }
                  onApprove={(tool) => void handleApproveTool(tool)}
                  onDisable={(tool) => void handleDisableTool(tool)}
                />
              ) : null}

              {/* Audit Logs — strictly admin/personal owner only */}
              {canManageShared ? (
                <details className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-3">
                  <summary className="text-xs font-semibold text-[#1a0e08] dark:text-[#F3EEE8] cursor-pointer">
                    {`Nhật ký kiểm tra gần đây (${auditLogs.length})`}
                  </summary>
                  {auditLogs.length === 0 ? (
                    <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A] mt-2">
                      Chưa có nhật ký nào.
                    </p>
                  ) : (
                    <ul className="mt-2 divide-y divide-[#E3DACE] dark:divide-[#2A231E] text-xs">
                      {auditLogs.slice(0, 10).map((entry) => (
                        <li
                          key={entry.id}
                          className="py-1.5 flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="font-mono text-[#1a0e08] dark:text-[#F3EEE8]">
                            {entry.action}
                          </span>
                          <span className="ext-tabular text-[#6A5F56] dark:text-[#AFA59A]">
                            {entry.createdAt}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {/* 3-Step Wizard Native Modal <dialog> */}
      <dialog
        ref={wizardDialogRef}
        className="ext-wizard-dialog"
        aria-labelledby={wizardTitleId}
        onCancel={(e) => {
          e.preventDefault();
          closeWizard();
        }}
        onClose={() => {
          if (wizardDialogRef.current) {
            wizardDialogRef.current.returnValue = '';
          }
          setWizardOpen(false);
          setWizardBusy(false);
          setEditingConnectorId(null);
          editBaselineRef.current = null;
          setPolicyDrafts({});
          clearCredentialInputs();
        }}
        onKeyDown={(e) => {
          if (
            e.key === 'Escape' &&
            !isNativeModalOpen(wizardDialogRef.current)
          ) {
            e.preventDefault();
            closeWizard();
            return;
          }
          if (e.key === 'Tab' && wizardDialogRef.current) {
            const dialog = wizardDialogRef.current;
            const focusables = getDialogFocusables(dialog);
            if (focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement as HTMLElement | null;
            if (
              e.shiftKey &&
              (active === first || active === dialog || !active || !dialog.contains(active))
            ) {
              e.preventDefault();
              last.focus();
            } else if (
              !e.shiftKey &&
              (active === last || active === dialog || !active || !dialog.contains(active))
            ) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
      >
        {wizardOpen ? (
          <>
            {!oauthConfirmConnector ? (
              <div aria-live="polite" className="sr-only">
                {liveAnnouncement}
              </div>
            ) : null}
            <div className="ext-dialog-header">
              <h2
                id={wizardTitleId}
                className="font-display text-lg font-semibold text-[#1a0e08] dark:text-[#F3EEE8]"
              >
                {editingConnectorId
                  ? `Cấu hình kết nối: ${step1Form.displayName || activeConnector?.displayName || ''}`
                  : 'Thêm kết nối mở rộng (MCP & OpenAPI)'}
              </h2>
              <button
                type="button"
                aria-label="Đóng trình hướng dẫn"
                className="ps-btn-quiet text-xs"
                onClick={closeWizard}
              >
                Đóng
              </button>
            </div>

            <nav aria-label="Các bước thiết lập" className="ext-stepper">
              <span
                className="ext-step-item"
                aria-current={wizardStep === 1 ? 'step' : undefined}
              >
                Bước 1: Nguồn &amp; Auth
              </span>
              <span
                className="ext-step-item"
                aria-current={wizardStep === 2 ? 'step' : undefined}
              >
                Bước 2: Duyệt Policy
              </span>
              <span
                className="ext-step-item"
                aria-current={wizardStep === 3 ? 'step' : undefined}
              >
                Bước 3: Kích hoạt
              </span>
            </nav>

            <div className="ext-dialog-body space-y-4">
              {wizardError ? (
                <div role="alert" className="ext-banner ext-banner-danger">
                  {wizardError}
                </div>
              ) : null}

              {wizardNotice ? (
                <div className="ext-banner ext-banner-info">
                  {wizardNotice}
                </div>
              ) : null}

              {wizardStep === 1 ? (
                <form
                  id={`${uid}-step1-form`}
                  noValidate
                  onSubmit={(e) => void handleStep1Submit(e)}
                  className="space-y-4"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor={`${uid}-driver`} className="ext-field-label">
                        Loại kết nối
                      </label>
                      <select
                        id={`${uid}-driver`}
                        disabled={Boolean(editingConnectorId)}
                        value={step1Form.driverType}
                        onChange={(e) =>
                          setStep1Form((prev) => ({
                            ...prev,
                            driverType: e.target.value as ExternalConnectorDriverType,
                          }))
                        }
                        className="ext-field-select"
                      >
                        <option value="mcp_http">MCP HTTP (Streamable HTTP)</option>
                        <option value="openapi_rest">OpenAPI REST (3.0 / 3.1)</option>
                      </select>
                    </div>

                    <div>
                      <label htmlFor={`${uid}-slug`} className="ext-field-label">
                        Mã định danh (slug)
                      </label>
                      <input
                        ref={slugRef}
                        id={`${uid}-slug`}
                        type="text"
                        autoFocus={!editingConnectorId}
                        disabled={Boolean(editingConnectorId)}
                        value={step1Form.slug}
                        aria-invalid={fieldInvalid('slug') ? 'true' : 'false'}
                        aria-describedby={
                          fieldInvalid('slug') ? `${uid}-slug-err` : undefined
                        }
                        onBlur={() => handleFieldBlur('slug', 'Mã định danh (slug)')}
                        onChange={(e) =>
                          setStep1Form((prev) => ({ ...prev, slug: e.target.value }))
                        }
                        placeholder="northwind-mcp"
                        className="ext-field-input font-mono"
                      />
                      {fieldInvalid('slug') ? (
                        <p id={`${uid}-slug-err`} className="ext-field-error">
                          {step1Errors.slug}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor={`${uid}-displayName`} className="ext-field-label">
                        Tên hiển thị
                      </label>
                      <input
                        ref={displayNameRef}
                        id={`${uid}-displayName`}
                        type="text"
                        autoFocus={Boolean(editingConnectorId)}
                        value={step1Form.displayName}
                        aria-invalid={fieldInvalid('displayName') ? 'true' : 'false'}
                        aria-describedby={
                          fieldInvalid('displayName')
                            ? `${uid}-displayName-err`
                            : undefined
                        }
                        onBlur={() => handleFieldBlur('displayName', 'Tên hiển thị')}
                        onChange={(e) =>
                          setStep1Form((prev) => ({
                            ...prev,
                            displayName: e.target.value,
                          }))
                        }
                        placeholder="Northwind CRM"
                        className="ext-field-input"
                      />
                      {fieldInvalid('displayName') ? (
                        <p id={`${uid}-displayName-err`} className="ext-field-error">
                          {step1Errors.displayName}
                        </p>
                      ) : null}
                    </div>

                    <div>
                      <label htmlFor={`${uid}-keywords`} className="ext-field-label">
                        Từ khoá định tuyến (phân cách bằng dấu phẩy)
                      </label>
                      <input
                        id={`${uid}-keywords`}
                        type="text"
                        value={step1Form.keywordsText}
                        onChange={(e) =>
                          setStep1Form((prev) => ({
                            ...prev,
                            keywordsText: e.target.value,
                          }))
                        }
                        placeholder="crm, orders, billing"
                        className="ext-field-input"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor={`${uid}-targetUrl`} className="ext-field-label">
                      {step1Form.driverType === 'mcp_http' ? 'Endpoint URL' : 'Base URL'}
                    </label>
                    <input
                      ref={targetUrlRef}
                      id={`${uid}-targetUrl`}
                      type="url"
                      value={step1Form.targetUrl}
                      aria-invalid={fieldInvalid('targetUrl') ? 'true' : 'false'}
                      aria-describedby={
                        fieldInvalid('targetUrl') ? `${uid}-targetUrl-err` : undefined
                      }
                      onBlur={() =>
                        handleFieldBlur(
                          'targetUrl',
                          step1Form.driverType === 'mcp_http' ? 'Endpoint URL' : 'Base URL',
                        )
                      }
                      onChange={(e) =>
                        setStep1Form((prev) => ({ ...prev, targetUrl: e.target.value }))
                      }
                      placeholder={
                        step1Form.driverType === 'mcp_http'
                          ? 'https://mcp.northwind.example/stream'
                          : 'https://api.northwind.example/v1'
                      }
                      className="ext-field-input font-mono"
                    />
                    {fieldInvalid('targetUrl') ? (
                      <p id={`${uid}-targetUrl-err`} className="ext-field-error">
                        {step1Errors.targetUrl}
                      </p>
                    ) : null}
                  </div>

                  <div>
                    <label htmlFor={`${uid}-description`} className="ext-field-label">
                      Mô tả ngắn (tuỳ chọn)
                    </label>
                    <input
                      id={`${uid}-description`}
                      type="text"
                      value={step1Form.description}
                      onChange={(e) =>
                        setStep1Form((prev) => ({
                          ...prev,
                          description: e.target.value,
                        }))
                      }
                      placeholder="Tra cứu và tạo đơn hàng nội bộ"
                      className="ext-field-input"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label htmlFor={`${uid}-authType`} className="ext-field-label">
                        Kiểu xác thực
                      </label>
                      <select
                        id={`${uid}-authType`}
                        value={step1Form.authType}
                        onChange={(e) => {
                          const nextAuth = e.target.value as ExternalConnectorAuthType;
                          setStep1Form((prev) => ({
                            ...prev,
                            authType: nextAuth,
                            initialSecret: '',
                            headerName:
                              nextAuth === 'api_key' ? 'X-API-Key' : 'Authorization',
                            prefix: nextAuth === 'bearer' ? 'Bearer' : '',
                          }));
                        }}
                        className="ext-field-select"
                      >
                        <option value="none">Không xác thực</option>
                        <option value="api_key">API Key</option>
                        <option value="bearer">Bearer Token</option>
                        <option value="basic">Basic Auth</option>
                        {oauthEnabled || step1Form.authType === 'oauth2_pkce' ? (
                          <option value="oauth2_pkce" disabled={!oauthEnabled}>
                            OAuth 2.0 + PKCE
                          </option>
                        ) : null}
                      </select>
                      <p className="text-xs text-[#6A5F56] dark:text-[#AFA59A] mt-1">
                        {oauthEnabled
                          ? 'Hỗ trợ OAuth 2.0 + PKCE với xác minh chống trộn lẫn (RFC 9700).'
                          : 'OAuth 2.0 (PKCE) sẽ được mở trong Giai đoạn 4.'}
                      </p>
                    </div>

                    {workspaceId !== 'personal' ? (
                      <div>
                        <label
                          htmlFor={`${uid}-authOwnership`}
                          className="ext-field-label"
                        >
                          Quyền sở hữu khoá
                        </label>
                        <select
                          id={`${uid}-authOwnership`}
                          value={step1Form.authOwnership}
                          onChange={(e) =>
                            setStep1Form((prev) => ({
                              ...prev,
                              authOwnership: e.target
                                .value as ExternalConnectorAuthOwnership,
                            }))
                          }
                          className="ext-field-select"
                        >
                          <option value="shared">Dùng chung toàn tổ chức</option>
                          <option value="per_member">Mỗi thành viên tự kết nối</option>
                        </select>
                      </div>
                    ) : null}
                  </div>

                  {step1Form.authType === 'api_key' ? (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label
                          htmlFor={`${uid}-placement`}
                          className="ext-field-label"
                        >
                          Vị trí gửi
                        </label>
                        <select
                          id={`${uid}-placement`}
                          value={step1Form.apiKeyPlacement}
                          onChange={(e) =>
                            setStep1Form((prev) => ({
                              ...prev,
                              apiKeyPlacement: e.target.value as 'header' | 'query',
                            }))
                          }
                          className="ext-field-select"
                        >
                          <option value="header">HTTP Header</option>
                          <option value="query">Query Parameter</option>
                        </select>
                      </div>

                      {step1Form.apiKeyPlacement === 'header' ? (
                        <>
                          <div>
                            <label
                              htmlFor={`${uid}-headerName`}
                              className="ext-field-label"
                            >
                              Tên Header
                            </label>
                            <input
                              ref={headerNameRef}
                              id={`${uid}-headerName`}
                              type="text"
                              value={step1Form.headerName}
                              aria-invalid={
                                fieldInvalid('headerName') ? 'true' : 'false'
                              }
                              aria-describedby={
                                fieldInvalid('headerName')
                                  ? `${uid}-headerName-err`
                                  : undefined
                              }
                              onBlur={() =>
                                handleFieldBlur('headerName', 'Tên Header')
                              }
                              onChange={(e) =>
                                setStep1Form((prev) => ({
                                  ...prev,
                                  headerName: e.target.value,
                                }))
                              }
                              className="ext-field-input font-mono"
                            />
                            {fieldInvalid('headerName') ? (
                              <p
                                id={`${uid}-headerName-err`}
                                className="ext-field-error"
                              >
                                {step1Errors.headerName}
                              </p>
                            ) : null}
                          </div>
                          <div>
                            <label htmlFor={`${uid}-prefix`} className="ext-field-label">
                              Tiền tố (tuỳ chọn)
                            </label>
                            <input
                              id={`${uid}-prefix`}
                              type="text"
                              value={step1Form.prefix}
                              onChange={(e) =>
                                setStep1Form((prev) => ({
                                  ...prev,
                                  prefix: e.target.value,
                                }))
                              }
                              placeholder="ApiKey"
                              className="ext-field-input font-mono"
                            />
                          </div>
                        </>
                      ) : (
                        <div>
                          <label
                            htmlFor={`${uid}-paramName`}
                            className="ext-field-label"
                          >
                            Tên tham số Query
                          </label>
                          <input
                            ref={paramNameRef}
                            id={`${uid}-paramName`}
                            type="text"
                            value={step1Form.paramName}
                            aria-invalid={
                              fieldInvalid('paramName') ? 'true' : 'false'
                            }
                            aria-describedby={
                              fieldInvalid('paramName')
                                ? `${uid}-paramName-err`
                                : undefined
                            }
                            onBlur={() =>
                              handleFieldBlur('paramName', 'Tên tham số Query')
                            }
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                paramName: e.target.value,
                              }))
                            }
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('paramName') ? (
                            <p id={`${uid}-paramName-err`} className="ext-field-error">
                              {step1Errors.paramName}
                            </p>
                          ) : null}
                        </div>
                      )}
                    </div>
                  ) : null}

                  {step1Form.authType === 'bearer' ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label
                          htmlFor={`${uid}-bearerHeader`}
                          className="ext-field-label"
                        >
                          Tên Header
                        </label>
                        <input
                          ref={headerNameRef}
                          id={`${uid}-bearerHeader`}
                          type="text"
                          value={step1Form.headerName}
                          aria-invalid={fieldInvalid('headerName') ? 'true' : 'false'}
                          aria-describedby={
                            fieldInvalid('headerName')
                              ? `${uid}-bearerHeader-err`
                              : undefined
                          }
                          onBlur={() => handleFieldBlur('headerName', 'Tên Header')}
                          onChange={(e) =>
                            setStep1Form((prev) => ({
                              ...prev,
                              headerName: e.target.value,
                            }))
                          }
                          className="ext-field-input font-mono"
                        />
                        {fieldInvalid('headerName') ? (
                          <p
                            id={`${uid}-bearerHeader-err`}
                            className="ext-field-error"
                          >
                            {step1Errors.headerName}
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label
                          htmlFor={`${uid}-bearerPrefix`}
                          className="ext-field-label"
                        >
                          Tiền tố
                        </label>
                        <input
                          id={`${uid}-bearerPrefix`}
                          type="text"
                          value={step1Form.prefix}
                          onChange={(e) =>
                            setStep1Form((prev) => ({ ...prev, prefix: e.target.value }))
                          }
                          placeholder="Bearer"
                          className="ext-field-input font-mono"
                        />
                      </div>
                    </div>
                  ) : null}

                  {step1Form.authType === 'basic' ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label
                          htmlFor={`${uid}-basicUsername`}
                          className="ext-field-label"
                        >
                          Tên đăng nhập Basic Auth
                        </label>
                        <input
                          ref={basicUsernameRef}
                          id={`${uid}-basicUsername`}
                          type="text"
                          value={step1Form.basicUsername}
                          aria-invalid={
                            fieldInvalid('basicUsername') ? 'true' : 'false'
                          }
                          aria-describedby={
                            fieldInvalid('basicUsername')
                              ? `${uid}-basicUsername-err`
                              : undefined
                          }
                          onBlur={() =>
                            handleFieldBlur(
                              'basicUsername',
                              'Tên đăng nhập Basic Auth',
                            )
                          }
                          onChange={(e) =>
                            setStep1Form((prev) => ({
                              ...prev,
                              basicUsername: e.target.value,
                            }))
                          }
                          className="ext-field-input"
                        />
                        {fieldInvalid('basicUsername') ? (
                          <p
                            id={`${uid}-basicUsername-err`}
                            className="ext-field-error"
                          >
                            {step1Errors.basicUsername}
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label
                          htmlFor={`${uid}-basicHeader`}
                          className="ext-field-label"
                        >
                          Tên Header
                        </label>
                        <input
                          ref={headerNameRef}
                          id={`${uid}-basicHeader`}
                          type="text"
                          value={step1Form.headerName}
                          aria-invalid={fieldInvalid('headerName') ? 'true' : 'false'}
                          aria-describedby={
                            fieldInvalid('headerName')
                              ? `${uid}-basicHeader-err`
                              : undefined
                          }
                          onBlur={() => handleFieldBlur('headerName', 'Tên Header')}
                          onChange={(e) =>
                            setStep1Form((prev) => ({
                              ...prev,
                              headerName: e.target.value,
                            }))
                          }
                          className="ext-field-input font-mono"
                        />
                        {fieldInvalid('headerName') ? (
                          <p
                            id={`${uid}-basicHeader-err`}
                            className="ext-field-error"
                          >
                            {step1Errors.headerName}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {step1Form.authType === 'oauth2_pkce' ? (
                    <div className="space-y-4 border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-4 bg-[#F8F4EE]/50 dark:bg-[#131010]">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor={`${uid}-authorizationUrl`}
                            className="ext-field-label"
                          >
                            Authorization URL
                          </label>
                          <input
                            ref={authorizationUrlRef}
                            id={`${uid}-authorizationUrl`}
                            type="url"
                            value={step1Form.authorizationUrl}
                            aria-invalid={
                              fieldInvalid('authorizationUrl') ? 'true' : 'false'
                            }
                            aria-describedby={
                              fieldInvalid('authorizationUrl')
                                ? `${uid}-authorizationUrl-err`
                                : undefined
                            }
                            onBlur={() =>
                              handleFieldBlur('authorizationUrl', 'Authorization URL')
                            }
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                authorizationUrl: e.target.value,
                              }))
                            }
                            placeholder="https://auth.northwind.example/authorize"
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('authorizationUrl') ? (
                            <p
                              id={`${uid}-authorizationUrl-err`}
                              className="ext-field-error"
                            >
                              {step1Errors.authorizationUrl}
                            </p>
                          ) : null}
                        </div>

                        <div>
                          <label htmlFor={`${uid}-tokenUrl`} className="ext-field-label">
                            Token URL
                          </label>
                          <input
                            ref={tokenUrlRef}
                            id={`${uid}-tokenUrl`}
                            type="url"
                            value={step1Form.tokenUrl}
                            aria-invalid={fieldInvalid('tokenUrl') ? 'true' : 'false'}
                            aria-describedby={
                              fieldInvalid('tokenUrl') ? `${uid}-tokenUrl-err` : undefined
                            }
                            onBlur={() => handleFieldBlur('tokenUrl', 'Token URL')}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                tokenUrl: e.target.value,
                              }))
                            }
                            placeholder="https://auth.northwind.example/token"
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('tokenUrl') ? (
                            <p id={`${uid}-tokenUrl-err`} className="ext-field-error">
                              {step1Errors.tokenUrl}
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label htmlFor={`${uid}-clientId`} className="ext-field-label">
                            Client ID
                          </label>
                          <input
                            ref={clientIdRef}
                            id={`${uid}-clientId`}
                            type="text"
                            value={step1Form.clientId}
                            aria-invalid={fieldInvalid('clientId') ? 'true' : 'false'}
                            aria-describedby={
                              fieldInvalid('clientId') ? `${uid}-clientId-err` : undefined
                            }
                            onBlur={() => handleFieldBlur('clientId', 'Client ID')}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                clientId: e.target.value,
                              }))
                            }
                            placeholder="planora-client-id"
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('clientId') ? (
                            <p id={`${uid}-clientId-err`} className="ext-field-error">
                              {step1Errors.clientId}
                            </p>
                          ) : null}
                        </div>

                        <div>
                          <label htmlFor={`${uid}-scopes`} className="ext-field-label">
                            Scopes (cách nhau bằng dấu cách hoặc dấu phẩy)
                          </label>
                          <input
                            id={`${uid}-scopes`}
                            type="text"
                            value={step1Form.scopesText}
                            aria-invalid={fieldInvalid('scopesText') ? 'true' : 'false'}
                            aria-describedby={
                              fieldInvalid('scopesText') ? `${uid}-scopes-err` : undefined
                            }
                            onBlur={() => handleFieldBlur('scopesText', 'Scopes')}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                scopesText: e.target.value,
                              }))
                            }
                            placeholder="read:records write:records"
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('scopesText') ? (
                            <p id={`${uid}-scopes-err`} className="ext-field-error">
                              {step1Errors.scopesText}
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor={`${uid}-issuerMode`}
                            className="ext-field-label"
                          >
                            Chế độ xác minh Issuer
                          </label>
                          <select
                            id={`${uid}-issuerMode`}
                            value={step1Form.issuerVerificationMode}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                issuerVerificationMode: e.target
                                  .value as ExternalOAuthIssuerVerificationMode,
                              }))
                            }
                            className="ext-field-select"
                          >
                            <option value="rfc9207_iss">
                              Shared callback (RFC 9207 iss)
                            </option>
                            <option value="dedicated_redirect_uri">
                              Callback URL riêng theo từng kết nối
                            </option>
                          </select>
                        </div>

                        <div>
                          <label
                            htmlFor={`${uid}-expectedIssuer`}
                            className="ext-field-label"
                          >
                            Expected Issuer
                          </label>
                          <input
                            ref={expectedIssuerRef}
                            id={`${uid}-expectedIssuer`}
                            type="url"
                            value={step1Form.expectedIssuer}
                            aria-invalid={
                              fieldInvalid('expectedIssuer') ? 'true' : 'false'
                            }
                            aria-describedby={
                              fieldInvalid('expectedIssuer')
                                ? `${uid}-expectedIssuer-err`
                                : undefined
                            }
                            onBlur={() =>
                              handleFieldBlur('expectedIssuer', 'Expected Issuer')
                            }
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                expectedIssuer: e.target.value,
                              }))
                            }
                            placeholder="https://auth.northwind.example"
                            className="ext-field-input font-mono"
                          />
                          {fieldInvalid('expectedIssuer') ? (
                            <p
                              id={`${uid}-expectedIssuer-err`}
                              className="ext-field-error"
                            >
                              {step1Errors.expectedIssuer}
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                        <div>
                          <label
                            htmlFor={`${uid}-tokenAuthMethod`}
                            className="ext-field-label"
                          >
                            Phương thức xác thực Token Endpoint
                          </label>
                          <select
                            id={`${uid}-tokenAuthMethod`}
                            value={step1Form.tokenEndpointAuthMethod}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                tokenEndpointAuthMethod: e.target
                                  .value as ExternalOAuthTokenAuthMethod,
                                ...(e.target.value === 'none'
                                  ? { initialSecret: '' }
                                  : {}),
                              }))
                            }
                            className="ext-field-select"
                          >
                            <option value="client_secret_post">
                              Client Secret (POST body)
                            </option>
                            <option value="client_secret_basic">
                              Client Secret (HTTP Basic)
                            </option>
                            <option value="none">
                              Public PKCE (không dùng Client Secret)
                            </option>
                          </select>
                        </div>

                        <label
                          htmlFor={`${uid}-rotatingRefresh`}
                          className="flex items-start gap-2 text-xs text-[#1a0e08] dark:text-[#F3EEE8] cursor-pointer pt-5"
                        >
                          <input
                            id={`${uid}-rotatingRefresh`}
                            type="checkbox"
                            checked={step1Form.rotatingRefreshTokens}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                rotatingRefreshTokens: e.target.checked,
                              }))
                            }
                            className="mt-0.5"
                          />
                          <span>Refresh token xoay vòng (Rotating)</span>
                        </label>
                      </div>

                      {canManageShared && step1Form.tokenEndpointAuthMethod !== 'none' ? (
                        <div>
                          <label
                            htmlFor={`${uid}-initialClientSecret`}
                            className="ext-field-label"
                          >
                            Client Secret (tuỳ chọn khi tạo)
                          </label>
                          <input
                            id={`${uid}-initialClientSecret`}
                            type="password"
                            value={step1Form.initialSecret}
                            onChange={(e) =>
                              setStep1Form((prev) => ({
                                ...prev,
                                initialSecret: e.target.value,
                              }))
                            }
                            autoComplete="new-password"
                            placeholder={
                              editingConnectorId
                                ? 'Nhập lại nếu muốn cập nhật Client Secret'
                                : 'Lưu riêng trong kho mật mã (write-only)'
                            }
                            className="ext-field-input"
                          />
                        </div>
                      ) : null}

                      {editingConnectorId &&
                      canManageShared &&
                      activeConnector?.authSummary?.oauthMeta?.redirectUri ? (
                        <OAuthRedirectUriBlock
                          oauthMeta={activeConnector.authSummary.oauthMeta}
                          copied={copiedRedirectUri}
                          onCopy={handleCopyRedirectUri}
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {step1Form.authType !== 'none' &&
                  step1Form.authType !== 'oauth2_pkce' ? (
                    <div>
                      <label
                        htmlFor={`${uid}-initialSecret`}
                        className="ext-field-label"
                      >
                        {secretFieldLabel(step1Form.authType)}
                      </label>
                      <input
                        id={`${uid}-initialSecret`}
                        type="password"
                        value={step1Form.initialSecret}
                        onChange={(e) =>
                          setStep1Form((prev) => ({
                            ...prev,
                            initialSecret: e.target.value,
                          }))
                        }
                        autoComplete="off"
                        placeholder={
                          editingConnectorId
                            ? 'Nhập lại nếu muốn cập nhật khoá'
                            : 'Nhập khoá để lưu ngay trước bước đồng bộ'
                        }
                        className="ext-field-input"
                      />
                    </div>
                  ) : null}
                </form>
              ) : null}

              {wizardStep === 2 && activeConnector ? (
                <div className="space-y-4">
                  {activeConnector.driverType === 'mcp_http' ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-3.5 bg-[#F8F4EE]/60 dark:bg-[#131010]">
                      <div className="text-xs text-[#51463E] dark:text-[#D7CEC4]">
                        Kết nối tới <span className="font-mono">{activeConnector.endpointOrigin}</span> để lấy danh sách công cụ mới nhất.
                      </div>
                      <button
                        type="button"
                        disabled={wizardBusy}
                        onClick={() => void handleSyncMcp()}
                        className="ps-btn text-xs"
                      >
                        {wizardBusy ? 'Đang đồng bộ...' : 'Đồng bộ công cụ MCP'}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-3 border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-3.5 bg-[#F8F4EE]/60 dark:bg-[#131010]">
                      <div>
                        <label
                          htmlFor={`${uid}-openapi-spec`}
                          className="ext-field-label"
                        >
                          Đặc tả OpenAPI 3.x (JSON hoặc YAML)
                        </label>
                        <textarea
                          id={`${uid}-openapi-spec`}
                          rows={6}
                          value={specText}
                          onChange={(e) => setSpecText(e.target.value)}
                          placeholder='{"openapi":"3.0.3","info":{"title":"Northwind API","version":"1.0.0"},"paths":{}}'
                          className="ext-field-textarea font-mono text-xs"
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <label className="text-xs text-[#51463E] dark:text-[#D7CEC4] flex flex-wrap items-center gap-2 min-w-0 max-w-full">
                          <span>Hoặc tải từ tệp:</span>
                          <input
                            type="file"
                            accept=".json,.yaml,.yml"
                            onChange={(e) =>
                              void handleSpecFileUpload(e.target.files?.[0])
                            }
                            className="text-xs min-w-0 max-w-full"
                          />
                        </label>
                        <button
                          type="button"
                          disabled={wizardBusy}
                          onClick={() => void handleImportOpenApi()}
                          className="ps-btn text-xs"
                        >
                          {wizardBusy ? 'Đang biên dịch...' : 'Nhập đặc tả OpenAPI'}
                        </button>
                      </div>
                    </div>
                  )}

                  {syncTruncationWarning ? (
                    <div className="ext-banner ext-banner-warning">
                      Máy chủ trả về nhiều hơn giới hạn 60 công cụ; chỉ 60 công cụ đầu tiên được nhập.
                    </div>
                  ) : null}

                  <ReapprovalAlertBanner count={reapprovalTools.length} />

                  <DisappearedToolsBanner count={disappearedTools.length} />

                  <PolicyReviewTable
                    connector={activeConnector}
                    tools={tools}
                    drafts={policyDrafts}
                    canManageShared={canManageShared}
                    busyToolKey={busyToolKey}
                    captionId={`${uid}-wizard-policy-caption`}
                    prefixId={`${uid}-wizard`}
                    onDraftChange={(toolKey, next) =>
                      setPolicyDrafts((prev) => ({
                        ...prev,
                        [policyDraftKey(activeConnector.id, toolKey)]: next,
                      }))
                    }
                    onApprove={(tool) => void handleApproveTool(tool)}
                    onDisable={(tool) => void handleDisableTool(tool)}
                  />
                </div>
              ) : null}

              {wizardStep === 3 && activeConnector ? (
                <div className="space-y-4">
                  <div className="ps-panel p-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                        {`${enabledTools.length} công cụ đang bật`}
                      </p>
                      <p className="text-xs text-[#51463E] dark:text-[#D7CEC4]">
                        {`Trạng thái hiện tại: ${activeConnector.status === 'active' ? 'Hoạt động' : activeConnector.status === 'paused' ? 'Tạm dừng' : 'Lỗi'}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      className="ps-btn-quiet text-xs"
                      onClick={() => void handleToggleConnectorStatus(activeConnector)}
                    >
                      {activeConnector.status === 'active' ? 'Tạm dừng' : 'Kích hoạt'}
                    </button>
                  </div>

                  {activeConnector.authType === 'oauth2_pkce' ? (
                    <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-4 space-y-3 bg-[#F8F4EE]/60 dark:bg-[#131010]">
                      {renderOAuthAuthSection(activeConnector, 'step3')}
                    </div>
                  ) : activeConnector.authType !== 'none' ? (
                    <div className="border border-[#E3DACE] dark:border-[#2A231E] rounded-lg p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
                          {activeConnector.authOwnership === 'per_member'
                            ? 'Kết nối khoá cá nhân (member_grant)'
                            : 'Khoá xác thực dùng chung'}
                        </p>
                        {activeCredentialRecord ? (
                          <span
                            className={`ext-pill ext-pill-${credentialBadgeMeta(activeCredentialRecord.status).tone}`}
                          >
                            {`${credentialBadgeMeta(activeCredentialRecord.status).label} (v${activeCredentialRecord.identityVersion})`}
                          </span>
                        ) : (
                          <span className="ext-pill ext-pill-neutral">Chưa gắn khoá</span>
                        )}
                      </div>
                      <form
                        className="flex flex-wrap items-end gap-3"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveCredential({
                            connector: activeConnector,
                            credentialKind: activeCredentialKind,
                            secret: memberSecret,
                            username: memberUsername,
                          });
                        }}
                      >
                        {activeConnector.authType === 'basic' ? (
                          <div className="min-w-[180px] flex-1">
                            <label
                              htmlFor={`${uid}-step3-user`}
                              className="ext-field-label"
                            >
                              {activeConnector.authOwnership === 'per_member'
                                ? 'Tên đăng nhập cá nhân'
                                : 'Tên đăng nhập Basic Auth'}
                            </label>
                            <input
                              id={`${uid}-step3-user`}
                              type="text"
                              value={memberUsername}
                              onChange={(e) => setMemberUsername(e.target.value)}
                              placeholder={
                                typeof activeConnector.authConfig?.username === 'string'
                                  ? activeConnector.authConfig.username
                                  : 'username'
                              }
                              className="ext-field-input"
                            />
                          </div>
                        ) : null}
                        <div className="min-w-[200px] flex-1">
                          <label
                            htmlFor={`${uid}-step3-secret`}
                            className="ext-field-label"
                          >
                            {secretFieldLabel(activeConnector.authType)}
                          </label>
                          <input
                            id={`${uid}-step3-secret`}
                            type="password"
                            value={memberSecret}
                            onChange={(e) => setMemberSecret(e.target.value)}
                            autoComplete="off"
                            placeholder={
                              activeCredentialRecord?.status === 'active'
                                ? 'Đã lưu · nhập lại nếu muốn đổi'
                                : 'Nhập khoá xác thực'
                            }
                            className="ext-field-input"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={Boolean(busyAction)}
                          className="ps-btn text-xs"
                        >
                          Lưu khoá
                        </button>
                      </form>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="ext-dialog-footer">
              <div>
                {wizardStep > 1 ? (
                  <button
                    type="button"
                    className="ps-btn-quiet text-xs"
                    disabled={wizardBusy}
                    onClick={() => setWizardStep((s) => (s === 3 ? 2 : 1))}
                  >
                    {wizardStep === 3 ? 'Quay lại Bước 2' : 'Quay lại Bước 1'}
                  </button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {wizardStep === 1 ? (
                  <button
                    type="submit"
                    form={`${uid}-step1-form`}
                    disabled={wizardBusy}
                    className="ps-btn text-xs"
                  >
                    {wizardBusy ? 'Đang lưu...' : 'Lưu & Tiếp tục sang Bước 2'}
                  </button>
                ) : wizardStep === 2 ? (
                  <button
                    type="button"
                    className="ps-btn text-xs"
                    disabled={wizardBusy}
                    onClick={() => {
                      setWizardError('');
                      setWizardStep(3);
                    }}
                  >
                    Tiếp tục sang Bước 3
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ps-btn text-xs"
                    onClick={closeWizard}
                  >
                    Hoàn tất
                  </button>
                )}
              </div>
            </div>
          </>
        ) : null}
      </dialog>

      {/* Delete Confirmation Native <dialog> */}
      <dialog
        ref={deleteDialogRef}
        className="ext-confirm-dialog"
        aria-labelledby={deleteTitleId}
        onCancel={(e) => {
          e.preventDefault();
          setDeleteTarget(null);
        }}
        onClose={() => {
          if (deleteDialogRef.current) {
            deleteDialogRef.current.returnValue = '';
          }
          setDeleteTarget(null);
        }}
        onKeyDown={(e) => {
          if (
            e.key === 'Escape' &&
            !isNativeModalOpen(deleteDialogRef.current)
          ) {
            e.preventDefault();
            setDeleteTarget(null);
          }
        }}
      >
        {deleteTarget ? (
          <>
            {!wizardOpen && !oauthConfirmConnector ? (
              <div aria-live="polite" className="sr-only">
                {liveAnnouncement}
              </div>
            ) : null}
            <div className="ext-dialog-header">
              <h2
                id={deleteTitleId}
                className="font-display text-base font-semibold text-[#1a0e08] dark:text-[#F3EEE8]"
              >
                {`Xoá kết nối ${deleteTarget.displayName}?`}
              </h2>
            </div>
            <div className="ext-dialog-body text-sm text-[#51463E] dark:text-[#D7CEC4]">
              {`Thao tác này sẽ xoá vĩnh viễn kết nối "${deleteTarget.displayName}" (${deleteTarget.slug}), toàn bộ chính sách công cụ và khoá xác thực liên quan.`}
            </div>
            <div className="ext-dialog-footer">
              <button
                ref={cancelDeleteBtnRef}
                type="button"
                autoFocus
                disabled={busyAction === 'delete'}
                onClick={() => setDeleteTarget(null)}
                className="ps-btn-quiet text-xs"
              >
                Giữ lại
              </button>
              <button
                type="button"
                disabled={busyAction === 'delete'}
                onClick={() => void handleConfirmDeleteConnector()}
                className="ps-btn-quiet ps-btn-danger text-xs"
              >
                {busyAction === 'delete' ? 'Đang xoá...' : 'Xác nhận xoá'}
              </button>
            </div>
          </>
        ) : null}
      </dialog>
      {/* 3-Hostname OAuth2 Confirmation Native Modal <dialog> (Modern Web Guidance) */}
      <dialog
        ref={oauthConfirmDialogRef}
        className="ext-confirm-dialog ext-oauth-confirm-dialog"
        aria-labelledby={oauthConfirmTitleId}
        onClose={() => {
          oauthStartControllerRef.current?.abort();
          oauthStartControllerRef.current = null;
          if (oauthConfirmDialogRef.current) {
            oauthConfirmDialogRef.current.returnValue = '';
          }
          setOAuthConfirmConnector(null);
          setOAuthStartError('');
        }}
      >
        {resolvedOAuthConfirmConnector && resolvedOAuthConfirmConnector.authSummary?.oauthMeta ? (() => {
          const confirmMeta = resolvedOAuthConfirmConnector.authSummary.oauthMeta;
          const hostsDiffer = areOAuthHostsDifferentBaseDomain(confirmMeta);
          return (
            <>
              <div aria-live="polite" className="sr-only">
                {liveAnnouncement}
              </div>
              <div className="ext-dialog-header">
                <h2
                  id={oauthConfirmTitleId}
                  className="font-display text-base font-semibold text-[#1a0e08] dark:text-[#F3EEE8]"
                >
                  Xác nhận 3 miền OAuth2 trước khi chuyển hướng
                </h2>
              </div>
              <div className="ext-dialog-body space-y-4">
                <p className="text-xs text-[#51463E] dark:text-[#D7CEC4]">
                  {`Kết nối "${resolvedOAuthConfirmConnector.displayName}" (${resolvedOAuthConfirmConnector.slug}) sẽ trao đổi quyền OAuth 2.0 với 3 máy chủ sau:`}
                </p>

                <table className="ext-host-table">
                  <thead>
                    <tr>
                      <th scope="col">Thành phần</th>
                      <th scope="col">Tên miền (Host)</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">Máy chủ uỷ quyền (Authorize)</th>
                      <td>{confirmMeta.authorizeHost}</td>
                    </tr>
                    <tr>
                      <th scope="row">Máy chủ cấp token (Token)</th>
                      <td>{confirmMeta.tokenHost}</td>
                    </tr>
                    <tr>
                      <th scope="row">Máy chủ dữ liệu (API / MCP)</th>
                      <td>{confirmMeta.resourceHost}</td>
                    </tr>
                  </tbody>
                </table>

                <dl className="ext-oauth-meta-list">
                  <dt>Expected Issuer</dt>
                  <dd className="font-mono">{confirmMeta.expectedIssuer}</dd>
                  <dt>Chế độ xác minh</dt>
                  <dd>
                    {confirmMeta.issuerVerificationMode === 'rfc9207_iss'
                      ? 'RFC 9207 iss'
                      : 'Callback URL riêng'}
                  </dd>
                </dl>

                {hostsDiffer ? (
                  <div role="alert" className="ext-banner ext-banner-danger">
                    Cảnh báo: 3 tên miền OAuth2 thuộc các miền gốc hoặc cổng khác nhau. Chỉ tiếp tục nếu bạn tin cậy cả 3 miền này để tránh rò rỉ token.
                  </div>
                ) : (
                  <div className="ext-banner ext-banner-warning">
                    Hãy kiểm tra kỹ cả 3 tên miền trước khi chuyển hướng sang trang cấp quyền OAuth2.
                  </div>
                )}

                {oauthStartError ? (
                  <div role="alert" className="ext-banner ext-banner-danger">
                    {oauthStartError}
                  </div>
                ) : null}
              </div>
              <div className="ext-dialog-footer">
                <button
                  ref={(el) => {
                    if (el) el.setAttribute('autofocus', '');
                  }}
                  type="button"
                  autoFocus
                  disabled={busyAction === 'oauth_start'}
                  onClick={closeOAuthConfirmModal}
                  className="ps-btn-quiet text-xs"
                >
                  Huỷ
                </button>
                <button
                  type="button"
                  disabled={busyAction === 'oauth_start'}
                  onClick={() => void handleConfirmStartOAuth()}
                  className="ps-btn text-xs"
                >
                  {busyAction === 'oauth_start'
                    ? 'Đang chuyển hướng...'
                    : 'Xác nhận & chuyển hướng'}
                </button>
              </div>
            </>
          );
        })() : null}
      </dialog>
    </section>
  );
}
