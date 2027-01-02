import {
  ALL_TOOLS,
  SERVICE_REGISTRY,
  type PluginRoutingMetadata,
  type ServiceDefinition,
  type ToolDefinition,
} from '@wap/tool-schemas';

export type TargetService = string;

export interface TrustedReplacementRule {
  pluginId: string;
  replacesPluginId: string;
}

export type TrustedReplacementsAllowlist =
  | ReadonlyArray<TrustedReplacementRule>
  | ReadonlyMap<string, string | ReadonlySet<string>>
  | Readonly<Record<string, string | readonly string[]>>;

export interface RouteIntentOptions {
  pluginRouting?: readonly PluginRoutingMetadata[];
  trustedReplacements?: TrustedReplacementsAllowlist;
}

const VALID_PLUGIN_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const SHARED_INTENT_KEYWORDS = [
  'chung',
  'nhóm',
  'team',
  'tổ chức',
  'shared',
  'group',
  'org',
  'organization',
  'workspace',
];

function mentionsKeyword(message: string, keyword: string): boolean {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(message);
}

// A task explicitly scoped to Jira should not match another service's generic task patterns.
const JIRA_SCOPED_TASK =
  /(?<![\p{L}\p{N}_])(?:công\s+việc|việc|tasks?)\s+(?:(?:đang\s+)?(?:quá\s+hạn|trễ\s+hạn|sắp\s+đến\s+hạn|chưa\s+hoàn\s+thành|chưa\s+xong)\s+)?(?:(?:trong|trên|thuộc|của)\s+(?:dự\s+án\s+)?|in\s+project\s+)(Jira)(?![\p{L}\p{N}_])/giu;

// "email thông báo" / "thông báo qua Gmail|Telegram" is scoped to that channel, not Slack.
const EMAIL_SCOPED_NOTICE =
  /(?<![\p{L}\p{N}_])(email|e-mail|gmail|thư(?:\s+điện\s+tử)?)\s+thông\s+báo(?![\p{L}\p{N}_])/giu;
const NON_SLACK_CHANNEL_NOTICE =
  /(?<![\p{L}\p{N}_])thông\s+báo\s+(?:qua|bằng|trên|vào|tới)\s+(gmail|email|e-mail|telegram|thư(?:\s+điện\s+tử)?)(?![\p{L}\p{N}_])/giu;

/** A completed action in an explicitly addressed notification is payload.
 * Keep any subsequent requested action and every later conversation line.
 * The original message still reaches the planner/model unchanged.
 */
function routingText(message: string, services: ServiceDefinition[]): string {
  return message.split('\n').map(line => {
    // Strip namespaced external tool identifiers (ext.<slug>...) and directly qualified generic noun phrases
    // so native fallback/shared keywords do not misfire when the user explicitly targets an external connector.
    let current = line
      .replace(
        /(?<![\p{L}\p{N}_])(?:issues?|tickets?|tasks?|cards?|prs?|pull\s+requests?)\s+(?:(?:trên|trong|của|thuộc|từ|ở|on|in|of|from|at)\s+)?ext\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/giu,
        ' ',
      )
      .replace(
        /(?<![\p{L}\p{N}_])ext\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*(?:\s+(?:issues?|tickets?|tasks?|cards?|prs?|pull\s+requests?))?/giu,
        ' ',
      );
    const quotedContent = /(?<![\p{L}\p{N}_])(?:với\s+)?nội\s+dung(?:\s+là)?\s*:\s*(?:"[^"]+"|“[^”]+”)/iu.exec(current);
    if (quotedContent) {
      const prefix = current.slice(0, quotedContent.index);
      const hasWriteVerb = /(?<![\p{L}\p{N}_])(?:tạo|viết|soạn|ghi|thêm|lưu|gửi)(?![\p{L}\p{N}_])/iu.test(prefix);
      const hasTargetArtifact =
        services.some(service => mentionsKeyword(prefix, service.id) || mentionsKeyword(prefix, service.name)) ||
        /(?<![\p{L}\p{N}_])(?:tài liệu|biên bản|google docs|docs|trang|page|email|thư)(?![\p{L}\p{N}_])/iu.test(prefix);
      if (hasWriteVerb && hasTargetArtifact) {
        current = prefix + current.slice(quotedContent.index + quotedContent[0].length);
      }
    }
    current = current
      .replace(JIRA_SCOPED_TASK, '$1')
      .replace(EMAIL_SCOPED_NOTICE, '$1')
      .replace(NON_SLACK_CHANNEL_NOTICE, '$1');
    const reported = /(?<![\p{L}\p{N}_])(?:là|rằng)\s+đã\s+tạo(?![\p{L}\p{N}_])/iu.exec(current);
    if (!reported) return current;
    const prefix = current.slice(0, reported.index);
    if (!/(?<![\p{L}\p{N}_])(?:báo|thông báo|gửi|notify|send)(?![\p{L}\p{N}_])/iu.test(prefix) ||
        !services.some(service => mentionsKeyword(prefix, service.id) || mentionsKeyword(prefix, service.name))) return current;
    const content = current.slice(reported.index + reported[0].length);
    const nextAction = /(?:[.;!?]\s*|\s+(?:rồi|và|sau đó)\s+)(?:tạo|mở|tìm|đọc|lấy|gửi|báo|thông báo|đặt|thêm|gán|cập nhật)(?![\p{L}\p{N}_])/iu.exec(content);
    return prefix + (nextAction ? content.slice(nextAction.index) : '');
  }).join('\n');
}

export interface RoutedIntent {
  services: TargetService[];
  /** Registered services the request needs that this session has not configured. */
  unavailable: Array<{ id: string; name: string }>;
}

export interface DetailedRoutedIntent extends RoutedIntent {
  matchedPrimary: boolean;
  matchedFallbackKeywords: boolean;
}

export function classifyIntent(
  message: string,
  toolCatalog: ToolDefinition[] = ALL_TOOLS,
  services: ServiceDefinition[] = SERVICE_REGISTRY,
  options?: RouteIntentOptions,
): TargetService[] {
  return routeIntent(message, toolCatalog, services, options).services;
}

function isTrustedReplacementAllowed(
  pluginId: string,
  targetId: string,
  allowlist: TrustedReplacementsAllowlist | undefined,
): boolean {
  if (!allowlist || !VALID_PLUGIN_ID.test(pluginId) || !VALID_PLUGIN_ID.test(targetId)) {
    return false;
  }
  if (Array.isArray(allowlist)) {
    return allowlist.some(
      (rule) =>
        Boolean(rule) &&
        rule.pluginId === pluginId &&
        rule.replacesPluginId === targetId,
    );
  }
  if (allowlist instanceof Map) {
    const allowed = allowlist.get(pluginId);
    if (typeof allowed === 'string') return allowed === targetId;
    if (allowed instanceof Set) return allowed.has(targetId);
    return false;
  }
  if (typeof allowlist === 'object' && Object.hasOwn(allowlist, pluginId)) {
    const allowed = (allowlist as Record<string, string | readonly string[]>)[pluginId];
    if (typeof allowed === 'string') return allowed === targetId;
    if (Array.isArray(allowed)) return allowed.includes(targetId);
  }
  return false;
}

function mergeUniqueStrings(base: readonly string[], extra: readonly string[] | undefined): string[] {
  if (!extra || extra.length === 0) return [...base];
  const seen = new Set(base);
  const merged = [...base];
  for (const item of extra) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

function mergeUniquePatterns(base: readonly RegExp[] | undefined, extra: readonly RegExp[] | undefined): RegExp[] | undefined {
  if (!extra || extra.length === 0) return base ? [...base] : undefined;
  const merged = base ? [...base] : [];
  const seen = new Set(merged.map((r) => `${r.source}::${r.flags}`));
  for (const pattern of extra) {
    const key = `${pattern.source}::${pattern.flags}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(pattern);
    }
  }
  return merged;
}

interface DynamicPluginRoutingState {
  effectiveServices: ServiceDefinition[];
  trustedReplacements: Map<string, string>;
  preferPersonalPlugins: ServiceDefinition[];
}

function resolveDynamicPluginRouting(
  baseServices: ServiceDefinition[],
  options?: RouteIntentOptions,
): DynamicPluginRoutingState {
  const pluginRouting = options?.pluginRouting;
  if (!pluginRouting || pluginRouting.length === 0) {
    return {
      effectiveServices: baseServices,
      trustedReplacements: new Map(),
      preferPersonalPlugins: [],
    };
  }

  const effectiveServices: ServiceDefinition[] = [];
  const indexById = new Map<string, number>();
  for (const svc of baseServices) {
    if (!indexById.has(svc.id)) {
      indexById.set(svc.id, effectiveServices.length);
      effectiveServices.push(svc);
    }
  }

  const candidateMetaById = new Map<string, PluginRoutingMetadata>();
  const preferPersonalIds = new Set<string>();

  for (const meta of pluginRouting) {
    if (!meta || typeof meta.pluginId !== 'string' || !VALID_PLUGIN_ID.test(meta.pluginId)) {
      continue;
    }
    const pluginId = meta.pluginId;
    const isExternal = meta.pluginKind === 'external' || pluginId === 'external';
    if (isExternal) {
      continue;
    }
    candidateMetaById.set(pluginId, meta);

    if (meta.preferPersonalOverShared === true) {
      preferPersonalIds.add(pluginId);
    }

    const existingIdx = indexById.get(pluginId);
    if (existingIdx !== undefined) {
      const existing = effectiveServices[existingIdx]!;
      effectiveServices[existingIdx] = {
        ...existing,
        ...(existing.scopeKey ? {} : meta.scopeKey ? { scopeKey: meta.scopeKey } : {}),
        intentKeywords: mergeUniqueStrings(existing.intentKeywords, meta.keywords),
        fallbackIntentKeywords: mergeUniqueStrings(
          existing.fallbackIntentKeywords ?? [],
          meta.fallbackKeywords,
        ),
        ...(mergeUniquePatterns(existing.intentPatterns, meta.intentPatterns)
          ? { intentPatterns: mergeUniquePatterns(existing.intentPatterns, meta.intentPatterns) }
          : {}),
      };
      continue;
    }

    const synthesized: ServiceDefinition = {
      id: pluginId,
      name: meta.displayName ?? pluginId,
      description: meta.displayName ?? pluginId,
      connection: meta.connection ?? (meta.preferPersonalOverShared ? 'personal' : 'shared'),
      scopes: [],
      scopeKey: meta.scopeKey ?? 'resources',
      scopeLabel: 'Resource ID',
      credentialFields: [],
      intentKeywords: mergeUniqueStrings([], meta.keywords),
      ...(meta.fallbackKeywords && meta.fallbackKeywords.length > 0
        ? { fallbackIntentKeywords: mergeUniqueStrings([], meta.fallbackKeywords) }
        : {}),
      ...(meta.intentPatterns && meta.intentPatterns.length > 0
        ? { intentPatterns: [...meta.intentPatterns] }
        : {}),
    };
    indexById.set(pluginId, effectiveServices.length);
    effectiveServices.push(synthesized);
  }

  // Trusted Override Guard (RF-5): fail closed unless non-external,
  // explicitly flagged trustedReplacement=true, and authorized by server allowlist.
  const trustedReplacements = new Map<string, string>();
  for (const [pluginId, meta] of candidateMetaById) {
    const targetId = meta.replacesPluginId;
    if (typeof targetId !== 'string' || targetId.length === 0 || targetId === pluginId) {
      continue;
    }
    const isExternal = meta.pluginKind === 'external' || pluginId === 'external';
    if (isExternal || meta.trustedReplacement !== true) {
      continue;
    }
    if (!indexById.has(targetId)) {
      continue;
    }
    if (isTrustedReplacementAllowed(pluginId, targetId, options?.trustedReplacements)) {
      trustedReplacements.set(pluginId, targetId);
    }
  }

  const preferPersonalPlugins = [...preferPersonalIds]
    .map((id) => effectiveServices[indexById.get(id)!])
    .filter((svc): svc is ServiceDefinition => Boolean(svc && svc.connection === 'personal' && svc.scopeKey));

  return { effectiveServices, trustedReplacements, preferPersonalPlugins };
}

function applyTrustedReplacements(
  list: ServiceDefinition[],
  effectiveServices: ServiceDefinition[],
  trustedReplacements: ReadonlyMap<string, string>,
): ServiceDefinition[] {
  if (trustedReplacements.size === 0 || list.length === 0) {
    return list;
  }
  let result = list;
  for (const [pluginId, targetId] of trustedReplacements) {
    const replacement = effectiveServices.find((s) => s.id === pluginId);
    if (!replacement) continue;
    if (result.some((s) => s.id === pluginId || s.id === targetId)) {
      result = result.filter((s) => s.id !== targetId);
      if (!result.some((s) => s.id === pluginId)) {
        result.push(replacement);
      }
    }
  }
  return result;
}

function applyPreferPersonalOverShared(
  list: ServiceDefinition[],
  intent: string,
  explicitlyNamed: readonly ServiceDefinition[],
  available: ReadonlySet<string>,
  preferPersonalPlugins: readonly ServiceDefinition[],
): ServiceDefinition[] {
  if (preferPersonalPlugins.length === 0 || list.length === 0) {
    return list;
  }
  const mentionsSharedGeneric = SHARED_INTENT_KEYWORDS.some((kw) => mentionsKeyword(intent, kw));
  let result = list;
  for (const personalSvc of preferPersonalPlugins) {
    const scopeKey = personalSvc.scopeKey;
    if (!scopeKey || scopeKey === 'calendars' || scopeKey === 'spreadsheets') {
      continue;
    }
    const hasPersonal = result.some((s) => s.id === personalSvc.id);
    const sharedMatches = result.filter((s) => s.connection !== 'personal' && s.scopeKey === scopeKey);
    if (sharedMatches.length === 0) continue;

    const explicitlyNamedShared = sharedMatches.some((s) => explicitlyNamed.includes(s));
    if (mentionsSharedGeneric || explicitlyNamedShared) continue;

    if (hasPersonal) {
      result = result.filter((s) => !(s.connection !== 'personal' && s.scopeKey === scopeKey));
    } else if (available.has(personalSvc.id)) {
      result = result
        .map((s) => (s.connection !== 'personal' && s.scopeKey === scopeKey ? personalSvc : s))
        .filter((s, idx, arr) => arr.findIndex((item) => item.id === s.id) === idx);
    }
  }
  return result;
}

export function routeIntent(
  message: string,
  toolCatalog: ToolDefinition[] = ALL_TOOLS,
  services: ServiceDefinition[] = SERVICE_REGISTRY,
  options?: RouteIntentOptions,
): RoutedIntent {
  const { services: routedServices, unavailable } = routeIntentDetailed(
    message,
    toolCatalog,
    services,
    options,
  );
  return { services: routedServices, unavailable };
}

export function routeIntentDetailed(
  message: string,
  toolCatalog: ToolDefinition[] = ALL_TOOLS,
  services: ServiceDefinition[] = SERVICE_REGISTRY,
  options?: RouteIntentOptions,
): DetailedRoutedIntent {
  const {
    effectiveServices,
    trustedReplacements,
    preferPersonalPlugins,
  } = resolveDynamicPluginRouting(services, options);
  const intent = routingText(message, effectiveServices);
  const available = new Set(toolCatalog.map((tool) => tool.service));
  const explicitlyNamed = effectiveServices.filter((service) =>
    mentionsKeyword(intent, service.id) || mentionsKeyword(intent, service.name)
  );
  let matched = effectiveServices.filter((service) =>
    explicitlyNamed.includes(service) ||
    service.intentKeywords.some((keyword) => mentionsKeyword(intent, keyword)) ||
    service.intentPatterns?.some((pattern) => pattern.test(intent))
  );
  // The personal Jira service replaces the legacy Jira route whenever it is
  // registered. Availability is checked below so a disconnected personal
  // service cannot fall back to the shared Basic-token connection.
  const personalJira = effectiveServices.find((service) => service.id === 'myjira');
  if (personalJira && matched.some((service) => service.id === personalJira.id || (service.name === personalJira.name && service.connection !== 'personal'))) {
    matched = matched.filter((service) => !(service.name === personalJira.name && service.connection !== 'personal'));
    if (!matched.some((service) => service.id === personalJira.id)) {
      matched.push(personalJira);
    }
  }
  matched = applyTrustedReplacements(matched, effectiveServices, trustedReplacements);
  const hasProjectIssueRoute = matched.some((service) => service.scopeKey === 'projects' || service.id === 'myjira');
  if (hasProjectIssueRoute) {
    matched = matched.filter((service) => {
      if (service.scopeKey !== 'repos' || available.has(service.id) || explicitlyNamed.includes(service)) {
        return true;
      }
      return service.intentKeywords.some(
        (keyword) => keyword !== 'issue' && keyword !== 'issues' && mentionsKeyword(intent, keyword),
      );
    });
  }
  const mentionsExplicitChannelService =
    explicitlyNamed.some((s) => s.scopeKey === 'channels') ||
    ['channel', 'channels', 'kênh'].some((keyword) => mentionsKeyword(intent, keyword)) ||
    /(?<![\p{L}\p{N}_])#[\p{L}\p{N}_-]+/u.test(intent);
  if (
    !mentionsExplicitChannelService &&
    matched.some((s) => s.scopeKey === 'channels' && !available.has(s.id))
  ) {
    const chatSvc = effectiveServices.find((s) => s.scopeKey === 'chats');
    if (chatSvc && available.has(chatSvc.id)) {
      const mappedIds = new Set(
        matched.map((s) => (s.scopeKey === 'channels' ? chatSvc.id : s.id)),
      );
      matched = effectiveServices.filter((s) => mappedIds.has(s.id));
    }
  }
  const mentionsSharedCalendar =
    mentionsKeyword(intent, 'lịch chung') ||
    mentionsKeyword(intent, 'lịch nhóm') ||
    mentionsKeyword(intent, 'lịch team') ||
    mentionsKeyword(intent, 'lịch tổ chức') ||
    mentionsKeyword(intent, 'lịch họp tổ chức') ||
    mentionsKeyword(intent, 'calendar chung') ||
    mentionsKeyword(intent, 'calendar tổ chức') ||
    mentionsKeyword(intent, 'google calendar chung') ||
    mentionsKeyword(intent, 'google calendar tổ chức') ||
    ['shared calendar', 'team calendar', 'group calendar', 'org calendar', 'organization calendar', 'workspace calendar', 'shared google calendar', 'team google calendar', 'group google calendar']
      .some(keyword => mentionsKeyword(intent, keyword));
  const hasPersonalCalendar = matched.some((s) => s.connection === 'personal' && s.scopeKey === 'calendars');
  const hasSharedCalendar = matched.some((s) => s.connection !== 'personal' && s.scopeKey === 'calendars');
  if (hasPersonalCalendar && hasSharedCalendar) {
    if (!mentionsSharedCalendar) {
      matched = matched.filter((s) => !(s.connection !== 'personal' && s.scopeKey === 'calendars'));
    }
  } else if (hasSharedCalendar && !hasPersonalCalendar && !mentionsSharedCalendar) {
    const personalCal = effectiveServices.find((s) => s.connection === 'personal' && s.scopeKey === 'calendars');
    if (
      personalCal &&
      available.has(personalCal.id) &&
      !matched.some((s) => s.scopeKey === 'calendars' && available.has(s.id))
    ) {
      matched = matched.map((s) => (s.connection !== 'personal' && s.scopeKey === 'calendars' ? personalCal : s));
    }
  }
  const mentionsSharedSheets =
    mentionsKeyword(intent, 'bảng tính chung') ||
    mentionsKeyword(intent, 'bảng tính nhóm') ||
    mentionsKeyword(intent, 'bảng tính team') ||
    mentionsKeyword(intent, 'bảng tính tổ chức') ||
    mentionsKeyword(intent, 'sheet chung') ||
    mentionsKeyword(intent, 'sheet tổ chức') ||
    mentionsKeyword(intent, 'sheets tổ chức') ||
    mentionsKeyword(intent, 'google sheets tổ chức') ||
    ['shared spreadsheet', 'team spreadsheet', 'team sheet', 'org spreadsheet', 'organization spreadsheet', 'org sheet', 'workspace spreadsheet']
      .some(keyword => mentionsKeyword(intent, keyword));
  const hasPersonalSheets = matched.some((s) => s.connection === 'personal' && s.scopeKey === 'spreadsheets');
  const hasSharedSheets = matched.some((s) => s.connection !== 'personal' && s.scopeKey === 'spreadsheets');
  if (hasPersonalSheets && hasSharedSheets) {
    if (!mentionsSharedSheets) {
      matched = matched.filter((s) => !(s.connection !== 'personal' && s.scopeKey === 'spreadsheets'));
    }
  } else if (hasSharedSheets && !hasPersonalSheets && !mentionsSharedSheets) {
    const personalSheets = effectiveServices.find((s) => s.connection === 'personal' && s.scopeKey === 'spreadsheets');
    if (personalSheets && available.has(personalSheets.id)) {
      matched = matched.map((s) => (s.connection !== 'personal' && s.scopeKey === 'spreadsheets' ? personalSheets : s));
    }
  }
  matched = applyPreferPersonalOverShared(matched, intent, explicitlyNamed, available, preferPersonalPlugins);
  let fallback = matched.length > 0 ? matched : applyTrustedReplacements(
    effectiveServices.filter((service) =>
      service.fallbackIntentKeywords?.some((keyword) => mentionsKeyword(intent, keyword))
    ),
    effectiveServices,
    trustedReplacements,
  );
  if (
    !mentionsExplicitChannelService &&
    fallback.some((s) => s.scopeKey === 'channels' && !available.has(s.id))
  ) {
    const chatSvc = effectiveServices.find((s) => s.scopeKey === 'chats');
    if (chatSvc && available.has(chatSvc.id)) {
      const mappedIds = new Set(
        fallback.map((s) => (s.scopeKey === 'channels' ? chatSvc.id : s.id)),
      );
      fallback = effectiveServices.filter((s) => mappedIds.has(s.id));
    }
  }
  if (
    !mentionsSharedCalendar &&
    fallback.some((s) => s.connection !== 'personal' && s.scopeKey === 'calendars') &&
    !fallback.some((s) => s.scopeKey === 'calendars' && available.has(s.id))
  ) {
    const personalCal = effectiveServices.find((s) => s.connection === 'personal' && s.scopeKey === 'calendars');
    if (personalCal && available.has(personalCal.id)) {
      fallback = fallback
        .map((s) => (s.connection !== 'personal' && s.scopeKey === 'calendars' ? personalCal : s))
        .filter((s, idx, arr) => arr.findIndex((item) => item.id === s.id) === idx);
    }
  }
  if (
    !mentionsSharedSheets &&
    fallback.some((s) => s.connection !== 'personal' && s.scopeKey === 'spreadsheets') &&
    !fallback.some((s) => s.scopeKey === 'spreadsheets' && available.has(s.id))
  ) {
    const personalSheets = effectiveServices.find((s) => s.connection === 'personal' && s.scopeKey === 'spreadsheets');
    if (personalSheets && available.has(personalSheets.id)) {
      fallback = fallback
        .map((s) => (s.connection !== 'personal' && s.scopeKey === 'spreadsheets' ? personalSheets : s))
        .filter((s, idx, arr) => arr.findIndex((item) => item.id === s.id) === idx);
    }
  }
  fallback = applyPreferPersonalOverShared(fallback, intent, explicitlyNamed, available, preferPersonalPlugins);
  // Explicit intent for a registered but unavailable service must not silently
  // fall back to another service's write tools.
  if (fallback.length > 0) {
    const unavailable = fallback.filter((service) => !available.has(service.id)).map(({ id, name }) => ({ id, name }));
    return unavailable.length > 0
      ? { services: [], unavailable, matchedPrimary: matched.length > 0, matchedFallbackKeywords: matched.length === 0 }
      : { services: fallback.map((service) => service.id), unavailable: [], matchedPrimary: matched.length > 0, matchedFallbackKeywords: matched.length === 0 };
  }
  const availableShared = applyTrustedReplacements(
    effectiveServices.filter((service) => service.connection !== 'personal' && available.has(service.id)),
    effectiveServices,
    trustedReplacements,
  ).filter((service) => service.connection !== 'personal' && available.has(service.id));
  return {
    services: availableShared.map((service) => service.id),
    unavailable: [],
    matchedPrimary: false,
    matchedFallbackKeywords: false,
  };
}

/** "A", "A và B", "A, B và C": the refusal names every service the request still needs. */
export function unavailableServiceReason(unavailable: RoutedIntent['unavailable']): string {
  const names = unavailable.map((service) => service.name);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} và ${names[names.length - 1]}` : names[0];
  return `${list} chưa được kết nối hoặc chưa có tài nguyên được phép.`;
}
