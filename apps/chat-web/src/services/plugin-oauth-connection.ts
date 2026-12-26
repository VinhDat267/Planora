import { authStorage } from './auth-storage';
import { sharesAuthSession } from './api-client';

const CONVERSATION_RETURN_RE =
  /^\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function pluginOAuthSessionOwner() {
  const initial = authStorage.getStoredTokens();
  return () => {
    const latest = authStorage.getStoredTokens();
    return (
      !!initial.accessToken &&
      latest.user?.id === initial.user?.id &&
      ((latest.accessToken === initial.accessToken &&
        latest.refreshToken === initial.refreshToken) ||
        sharesAuthSession(initial.accessToken, latest.accessToken))
    );
  };
}

export function redirectToExternalOAuth(url: string): void {
  const target = new URL(url);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error('URL chuyển hướng OAuth2 không hợp lệ.');
  }
  window.location.assign(target.href);
}

export interface PluginOAuthNoticePayload {
  connectorId?: string;
  status: 'active';
}

let notice: { userId?: string; payload: PluginOAuthNoticePayload } | undefined;

export const pluginOAuthConnectionNotice = {
  set(payload: PluginOAuthNoticePayload) {
    notice = { userId: authStorage.getStoredTokens().user?.id, payload };
  },
  take(userId?: string): PluginOAuthNoticePayload | undefined {
    const own = notice;
    notice = undefined;
    return own?.userId === userId ? own?.payload : undefined;
  },
};

export function safePluginOAuthReturnPath(returnTo?: unknown): string {
  if (typeof returnTo === 'string') {
    if (
      returnTo === '/settings' ||
      returnTo === '/settings#external-connectors' ||
      returnTo === '/settings#github' ||
      returnTo === '/settings#trello'
    ) {
      return returnTo;
    }
    if (CONVERSATION_RETURN_RE.test(returnTo)) {
      return returnTo;
    }
  }
  return '/settings#external-connectors';
}

const CALLBACK_ERROR_MESSAGES: Record<string, string> = {
  OAUTH_ISSUER_MISMATCH:
    'Máy chủ uỷ quyền (issuer) trả về không khớp với cấu hình kết nối. Yêu cầu đã bị huỷ để chống tấn công trộn lẫn (mix-up); hãy kết nối lại từ đầu.',
  OAUTH_DUPLICATE_ISSUER_PARAM:
    'Phản hồi OAuth chứa nhiều tham số iss trùng lặp không hợp lệ. Yêu cầu đã bị huỷ để bảo vệ kết nối; hãy thử kết nối lại.',
  OAUTH_CALLBACK_ROUTE_MISMATCH:
    'Đường dẫn callback OAuth không khớp với chế độ xác minh của kết nối. Hãy kiểm tra lại URL callback đã đăng ký và thử lại.',
  OAUTH_STATE_INVALID:
    'Yêu cầu kết nối OAuth 2.0 đã hết hạn hoặc không còn hợp lệ. Hãy quay lại Cài đặt và bấm "Kết nối OAuth2" lại.',
  OAUTH_CALLBACK_INVALID:
    'Tham số phản hồi OAuth 2.0 thiếu hoặc không hợp lệ. Hãy quay lại Cài đặt và thử kết nối lại.',
  CONNECTOR_CONFIG_CHANGED:
    'Cấu hình OAuth của kết nối đã thay đổi trước khi hoàn tất cấp quyền. Hãy kiểm tra lại cấu hình và kết nối lại.',
  OAUTH_GRANT_SUPERSEDED:
    'Phiên kết nối OAuth này đã bị huỷ hoặc bị thay thế bởi lần ngắt kết nối hay cấp quyền mới hơn. Vui lòng quay lại Cài đặt và thử kết nối lại.',
  CLIENT_SECRET_REQUIRED:
    'Kết nối yêu cầu Client Secret trước khi trao đổi mã OAuth. Quản trị viên cần lưu Client Secret rồi thử lại.',
  EXTERNAL_OAUTH_DISABLED:
    'Tính năng OAuth 2.0 cho kết nối mở rộng hiện đang tắt trên máy chủ.',
  OAUTH_HOSTS_NOT_CONFIRMED:
    'Chưa xác nhận đầy đủ 3 tên miền OAuth2 (Authorize, Token, API/MCP).',
  OAUTH_TOKEN_EXCHANGE_FAILED:
    'Không thể trao đổi mã xác thực với máy chủ Token OAuth 2.0. Hãy kiểm tra cấu hình và thử lại.',
  OAUTH_RECONNECT_REQUIRED:
    'Phiên OAuth 2.0 đã hết hạn hoặc bị thu hồi. Hãy quay lại Cài đặt để kết nối lại OAuth2.',
  CONNECTOR_NOT_FOUND:
    'Không tìm thấy kết nối mở rộng tương ứng.',
  CONNECTOR_NOT_ACTIVE:
    'Kết nối đang tạm dừng hoặc lỗi. Hãy kích hoạt lại trước khi kết nối OAuth2.',
  PLUGIN_OAUTH_NOT_SUPPORTED:
    'Dịch vụ này chưa hỗ trợ luồng OAuth chung.',
  INVALID_SESSION:
    'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại rồi kết nối OAuth2.',
  TOO_MANY_REQUESTS:
    'Bạn thao tác quá nhanh. Vui lòng đợi một lát rồi thử lại.',
};

export function pluginOAuthCallbackError(code?: string): string {
  return (
    (code ? CALLBACK_ERROR_MESSAGES[code] : undefined) ??
    'Không thể hoàn tất kết nối OAuth 2.0. Hãy trở về trang Kết nối dịch vụ để thử lại.'
  );
}

export function pluginOAuthUpstreamError(errorCode?: string): string {
  switch (errorCode) {
    case 'access_denied':
      return 'Bạn đã huỷ cấp quyền OAuth2.';
    case 'unauthorized_client':
      return 'Ứng dụng OAuth chưa được phép sử dụng phương thức cấp quyền này.';
    case 'invalid_scope':
      return 'Phạm vi quyền (scope) yêu cầu không hợp lệ hoặc không được nhà cung cấp hỗ trợ.';
    case 'server_error':
    case 'temporarily_unavailable':
      return 'Máy chủ uỷ quyền OAuth đang gặp sự cố tạm thời. Vui lòng thử lại sau.';
    default:
      return 'Nhà cung cấp OAuth từ chối hoặc không thể hoàn tất yêu cầu cấp quyền.';
  }
}
