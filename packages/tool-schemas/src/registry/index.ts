import type { PluginConnectMode } from '../plugin.js';
import type { ServiceDefinition, ToolDefinition } from '../types.js';
import { TRELLO_SERVICE } from './trello.js';
import { SLACK_SERVICE } from './slack.js';
import { GITHUB_SERVICE } from './github.js';
import { SHEETS_SERVICE } from './sheets.js';
import { CALENDAR_SERVICE } from './calendar.js';
import { NOTION_SERVICE } from './notion.js';
import { TELEGRAM_SERVICE } from './telegram.js';
import { JIRA_SERVICE } from './jira.js';
import { GMAIL_SERVICE } from './gmail.js';
import { MYCALENDAR_SERVICE } from './mycalendar.js';
import { MYSHEETS_SERVICE } from './mysheets.js';
import { MYJIRA_SERVICE } from './myjira.js';
import { TRELLO_TOOLS, TRELLO_OAUTH_TOOLS } from '../trello.js';
import { SLACK_TOOLS, SLACK_EXTENDED_TOOLS } from '../slack.js';
import { GITHUB_TOOLS, GITHUB_OAUTH_TOOLS } from '../github.js';
import { SHEETS_TOOLS, SHEETS_EXTENDED_TOOLS } from '../sheets.js';
import { CALENDAR_TOOLS } from '../calendar.js';
import { NOTION_TOOLS, NOTION_OAUTH_TOOLS } from '../notion.js';
import { TELEGRAM_TOOLS, TELEGRAM_OAUTH_TOOLS } from '../telegram.js';
import { JIRA_TOOLS } from '../jira.js';
import { GMAIL_TOOLS } from '../gmail.js';
import { MYCALENDAR_TOOLS } from '../mycalendar.js';
import { MYSHEETS_TOOLS } from '../mysheets.js';
import { MYJIRA_TOOLS } from '../myjira.js';

export type LegacyServiceAuthKind =
  | 'shared_credentials'
  | 'service_account'
  | 'personal_oauth'
  | 'personal_pairing'
  | 'hybrid_shared_and_personal_oauth'
  | 'retired_shared'
  | 'personal_opt_in';

export type PersonalOAuthStrategy = 'boards' | 'repos' | 'chats' | 'databases';

export interface ServiceRegistryMetadata {
  readonly id: string;
  readonly definition: ServiceDefinition;
  readonly inServiceRegistry: boolean;
  readonly authKind: LegacyServiceAuthKind;
  readonly supportsSharedFallback: boolean;
  readonly isServiceAccount: boolean;
  readonly retiredInProduction: boolean;
  readonly personalStrategy?: PersonalOAuthStrategy;
  readonly baseTools: readonly ToolDefinition[];
  readonly oauthTools: readonly ToolDefinition[];
  readonly extendedTools: readonly ToolDefinition[];
  readonly ui: {
    readonly category: string;
    readonly iconKey: string;
    readonly connectMode: PluginConnectMode;
  };
}

export const SERVICE_REGISTRY: ServiceDefinition[] = [
  TRELLO_SERVICE,
  SLACK_SERVICE,
  GITHUB_SERVICE,
  SHEETS_SERVICE,
  CALENDAR_SERVICE,
  NOTION_SERVICE,
  TELEGRAM_SERVICE,
  JIRA_SERVICE,
];

export const PERSONAL_OPT_IN_SERVICES: readonly ServiceDefinition[] = [
  GMAIL_SERVICE,
  MYCALENDAR_SERVICE,
  MYSHEETS_SERVICE,
  MYJIRA_SERVICE,
];

export function isServiceAccountDefinition(definitionOrId: ServiceDefinition | string): boolean {
  const def = typeof definitionOrId === 'string' ? getServiceDefinition(definitionOrId) : definitionOrId;
  if (def) {
    return def.credentialFields.some((field) => field.key === 'privateKey');
  }
  return (
    typeof definitionOrId === 'string' &&
    (definitionOrId === 'google-calendar' || definitionOrId === 'google-sheets')
  );
}

const SERVICE_REGISTRY_METADATA_BY_ID: ReadonlyMap<string, ServiceRegistryMetadata> = new Map<
  string,
  ServiceRegistryMetadata
>([
  [
    TRELLO_SERVICE.id,
    {
      id: TRELLO_SERVICE.id,
      definition: TRELLO_SERVICE,
      inServiceRegistry: true,
      authKind: 'personal_oauth',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      personalStrategy: 'boards',
      baseTools: TRELLO_TOOLS,
      oauthTools: TRELLO_OAUTH_TOOLS,
      extendedTools: [],
      ui: { category: 'project_management', iconKey: TRELLO_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    SLACK_SERVICE.id,
    {
      id: SLACK_SERVICE.id,
      definition: SLACK_SERVICE,
      inServiceRegistry: true,
      authKind: 'shared_credentials',
      supportsSharedFallback: true,
      isServiceAccount: false,
      retiredInProduction: false,
      baseTools: SLACK_TOOLS,
      oauthTools: [],
      extendedTools: SLACK_EXTENDED_TOOLS,
      ui: { category: 'messaging', iconKey: SLACK_SERVICE.id, connectMode: 'shared_credentials' },
    },
  ],
  [
    GITHUB_SERVICE.id,
    {
      id: GITHUB_SERVICE.id,
      definition: GITHUB_SERVICE,
      inServiceRegistry: true,
      authKind: 'personal_oauth',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      personalStrategy: 'repos',
      baseTools: GITHUB_TOOLS,
      oauthTools: GITHUB_OAUTH_TOOLS,
      extendedTools: [],
      ui: { category: 'developer_tools', iconKey: GITHUB_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    SHEETS_SERVICE.id,
    {
      id: SHEETS_SERVICE.id,
      definition: SHEETS_SERVICE,
      inServiceRegistry: true,
      authKind: 'service_account',
      supportsSharedFallback: true,
      isServiceAccount: isServiceAccountDefinition(SHEETS_SERVICE),
      retiredInProduction: false,
      baseTools: SHEETS_TOOLS,
      oauthTools: [],
      extendedTools: SHEETS_EXTENDED_TOOLS,
      ui: { category: 'spreadsheets', iconKey: SHEETS_SERVICE.id, connectMode: 'shared_credentials' },
    },
  ],
  [
    CALENDAR_SERVICE.id,
    {
      id: CALENDAR_SERVICE.id,
      definition: CALENDAR_SERVICE,
      inServiceRegistry: true,
      authKind: 'service_account',
      supportsSharedFallback: true,
      isServiceAccount: isServiceAccountDefinition(CALENDAR_SERVICE),
      retiredInProduction: false,
      baseTools: CALENDAR_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'calendar', iconKey: CALENDAR_SERVICE.id, connectMode: 'shared_credentials' },
    },
  ],
  [
    NOTION_SERVICE.id,
    {
      id: NOTION_SERVICE.id,
      definition: NOTION_SERVICE,
      inServiceRegistry: true,
      authKind: 'hybrid_shared_and_personal_oauth',
      supportsSharedFallback: true,
      isServiceAccount: false,
      retiredInProduction: false,
      personalStrategy: 'databases',
      baseTools: NOTION_TOOLS,
      oauthTools: NOTION_OAUTH_TOOLS,
      extendedTools: [],
      ui: { category: 'knowledge_base', iconKey: NOTION_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    TELEGRAM_SERVICE.id,
    {
      id: TELEGRAM_SERVICE.id,
      definition: TELEGRAM_SERVICE,
      inServiceRegistry: true,
      authKind: 'personal_pairing',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      personalStrategy: 'chats',
      baseTools: TELEGRAM_TOOLS,
      oauthTools: TELEGRAM_OAUTH_TOOLS,
      extendedTools: [],
      ui: { category: 'messaging', iconKey: TELEGRAM_SERVICE.id, connectMode: 'pairing' },
    },
  ],
  [
    JIRA_SERVICE.id,
    {
      id: JIRA_SERVICE.id,
      definition: JIRA_SERVICE,
      inServiceRegistry: true,
      authKind: 'retired_shared',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: true,
      baseTools: JIRA_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'project_management', iconKey: JIRA_SERVICE.id, connectMode: 'shared_credentials' },
    },
  ],
]);

const PERSONAL_OPT_IN_METADATA_BY_ID: ReadonlyMap<string, ServiceRegistryMetadata> = new Map<
  string,
  ServiceRegistryMetadata
>([
  [
    GMAIL_SERVICE.id,
    {
      id: GMAIL_SERVICE.id,
      definition: GMAIL_SERVICE,
      inServiceRegistry: false,
      authKind: 'personal_opt_in',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      baseTools: GMAIL_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'email', iconKey: GMAIL_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    MYCALENDAR_SERVICE.id,
    {
      id: MYCALENDAR_SERVICE.id,
      definition: MYCALENDAR_SERVICE,
      inServiceRegistry: false,
      authKind: 'personal_opt_in',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      baseTools: MYCALENDAR_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'calendar', iconKey: MYCALENDAR_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    MYSHEETS_SERVICE.id,
    {
      id: MYSHEETS_SERVICE.id,
      definition: MYSHEETS_SERVICE,
      inServiceRegistry: false,
      authKind: 'personal_opt_in',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      baseTools: MYSHEETS_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'spreadsheets', iconKey: MYSHEETS_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
  [
    MYJIRA_SERVICE.id,
    {
      id: MYJIRA_SERVICE.id,
      definition: MYJIRA_SERVICE,
      inServiceRegistry: false,
      authKind: 'personal_opt_in',
      supportsSharedFallback: false,
      isServiceAccount: false,
      retiredInProduction: false,
      baseTools: MYJIRA_TOOLS,
      oauthTools: [],
      extendedTools: [],
      ui: { category: 'project_management', iconKey: MYJIRA_SERVICE.id, connectMode: 'oauth2' },
    },
  ],
]);

export function getServiceDefinition(id: string): ServiceDefinition | undefined {
  return SERVICE_REGISTRY.find((service) => service.id === id);
}

/** Lists static metadata for every service in SERVICE_REGISTRY in canonical registry order. */
export function listServiceRegistryMetadata(): readonly ServiceRegistryMetadata[] {
  return SERVICE_REGISTRY.map((service) => SERVICE_REGISTRY_METADATA_BY_ID.get(service.id)!);
}

/** Lists static metadata for personal opt-in services excluded from SERVICE_REGISTRY. */
export function listPersonalOptInMetadata(): readonly ServiceRegistryMetadata[] {
  return PERSONAL_OPT_IN_SERVICES.map((service) => PERSONAL_OPT_IN_METADATA_BY_ID.get(service.id)!);
}

/** Resolves metadata for a shared, personal, or opt-in legacy service ID. */
export function getServiceMetadata(id: string): ServiceRegistryMetadata | undefined {
  return SERVICE_REGISTRY_METADATA_BY_ID.get(id) ?? PERSONAL_OPT_IN_METADATA_BY_ID.get(id);
}

/** Returns tool definitions associated with a legacy service without mutating canonical arrays. */
export function getToolsForService(
  id: string,
  options?: { includeOAuth?: boolean; includeExtended?: boolean },
): ToolDefinition[] {
  const meta = getServiceMetadata(id);
  if (!meta) return [];
  return [
    ...meta.baseTools,
    ...(options?.includeOAuth ? meta.oauthTools : []),
    ...(options?.includeExtended ? meta.extendedTools : []),
  ];
}
