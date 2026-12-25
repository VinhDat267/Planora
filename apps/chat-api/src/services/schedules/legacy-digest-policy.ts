import type pg from 'pg';
import { loadGmailDigestBinding } from './gmail-digest-binding.js';

export type LegacyDigestKind =
  | 'calendar_digest'
  | 'sheets_digest'
  | 'github_digest'
  | 'trello_digest'
  | 'notion_digest'
  | 'myjira_digest'
  | 'telegram_digest'
  | 'slack_digest';

export interface ClassifyLegacyDigestInput {
  isGenericDigestSchedule: boolean;
  reauthorize: boolean;
  services: readonly string[];
  existingKind?: string | null;
  candidateConfig?: Record<string, any> | null;
}

/**
 * Classifies a non-V1 schedule proposal/update into its legacy digest kind.
 * Isolated here so `schedule-service.ts` does not carry per-service legacy routing branches
 * or wrapper indirection for migrated native pilots.
 */
export function classifyLegacyDigestScheduleKind(
  input: ClassifyLegacyDigestInput,
): LegacyDigestKind | null {
  const { isGenericDigestSchedule, reauthorize, services, existingKind, candidateConfig } = input;
  if (isGenericDigestSchedule) {
    return null;
  }

  const hasGithubDigestCandidate =
    Boolean(candidateConfig) &&
    Array.isArray(candidateConfig?.repos) &&
    typeof candidateConfig?.staleDays === 'number';
  const hasTrelloDigestCandidate =
    Boolean(candidateConfig) && Array.isArray(candidateConfig?.boards);
  const hasNotionDigestCandidate =
    Boolean(candidateConfig) && Array.isArray(candidateConfig?.databases);
  const hasMyJiraDigestCandidate =
    Boolean(candidateConfig) && Array.isArray(candidateConfig?.projects);
  const candidateHasTelegramSources = Boolean(
    candidateConfig && typeof candidateConfig === 'object' && 'sources' in candidateConfig,
  );
  const candidateIsSlackMultiSource = Boolean(
    candidateConfig &&
      typeof candidateConfig === 'object' &&
      'sources' in candidateConfig &&
      candidateConfig.destination === 'slack',
  );
  const candidateHasNotionDatabases = Boolean(
    candidateConfig && typeof candidateConfig === 'object' && 'databases' in candidateConfig,
  );

  const hasGithubService = services.includes('github');
  const hasTrelloService = services.includes('trello');

  const isCalendarSchedule =
    !reauthorize &&
    (existingKind === 'calendar_digest' ||
      (!candidateHasTelegramSources &&
        !hasGithubDigestCandidate &&
        !hasTrelloDigestCandidate &&
        !hasNotionDigestCandidate &&
        !hasMyJiraDigestCandidate &&
        existingKind !== 'digest' &&
        existingKind !== 'telegram_digest' &&
        existingKind !== 'slack_digest' &&
        existingKind !== 'github_digest' &&
        existingKind !== 'trello_digest' &&
        existingKind !== 'notion_digest' &&
        existingKind !== 'myjira_digest' &&
        existingKind !== 'sheets_digest' &&
        (services.includes('mycalendar') || (services.includes('calendar') && !hasGithubService))));
  if (isCalendarSchedule) return 'calendar_digest';

  const isSheetsSchedule =
    (reauthorize && existingKind === 'sheets_digest') ||
    existingKind === 'sheets_digest' ||
    (!candidateHasTelegramSources &&
      !hasGithubDigestCandidate &&
      !hasTrelloDigestCandidate &&
      !hasNotionDigestCandidate &&
      !hasMyJiraDigestCandidate &&
      existingKind !== 'digest' &&
      existingKind !== 'telegram_digest' &&
      existingKind !== 'slack_digest' &&
      existingKind !== 'github_digest' &&
      existingKind !== 'trello_digest' &&
      existingKind !== 'notion_digest' &&
      existingKind !== 'myjira_digest' &&
      existingKind !== 'calendar_digest' &&
      (services.includes('mysheets') || services.includes('sheets')));
  if (isSheetsSchedule) return 'sheets_digest';

  const isGithubSchedule =
    !reauthorize &&
    !candidateIsSlackMultiSource &&
    existingKind !== 'slack_digest' &&
    (hasGithubDigestCandidate ||
      (existingKind === 'github_digest' && !candidateHasTelegramSources) ||
      (!candidateHasTelegramSources &&
        !services.includes('telegram') &&
        (hasGithubService || existingKind === 'github_digest')));
  if (isGithubSchedule) return 'github_digest';

  const isTrelloSchedule =
    !reauthorize &&
    !candidateIsSlackMultiSource &&
    existingKind !== 'slack_digest' &&
    (hasTrelloDigestCandidate ||
      (existingKind === 'trello_digest' && !candidateHasTelegramSources) ||
      (!candidateHasTelegramSources &&
        !services.includes('telegram') &&
        (hasTrelloService || existingKind === 'trello_digest')));
  if (isTrelloSchedule) return 'trello_digest';

  const isNotionSchedule =
    !reauthorize &&
    !candidateIsSlackMultiSource &&
    existingKind !== 'slack_digest' &&
    (hasNotionDigestCandidate ||
      candidateHasNotionDatabases ||
      (existingKind === 'notion_digest' && !candidateHasTelegramSources) ||
      (!candidateHasTelegramSources &&
        !services.includes('telegram') &&
        (services.includes('notion') || existingKind === 'notion_digest')));
  if (isNotionSchedule) return 'notion_digest';

  const isMyJiraSchedule =
    !reauthorize &&
    !candidateIsSlackMultiSource &&
    existingKind !== 'slack_digest' &&
    (hasMyJiraDigestCandidate ||
      (existingKind === 'myjira_digest' && !candidateHasTelegramSources) ||
      (!candidateHasTelegramSources &&
        !services.includes('telegram') &&
        (services.includes('myjira') || existingKind === 'myjira_digest')));
  if (isMyJiraSchedule) return 'myjira_digest';

  const isTelegramSchedule =
    (!reauthorize || existingKind === 'telegram_digest') &&
    !candidateIsSlackMultiSource &&
    existingKind !== 'slack_digest' &&
    (services.includes('telegram') ||
      existingKind === 'telegram_digest' ||
      (candidateHasTelegramSources && !candidateIsSlackMultiSource));
  if (isTelegramSchedule) return 'telegram_digest';

  const isSlackSchedule =
    (!reauthorize || existingKind === 'slack_digest') &&
    (candidateIsSlackMultiSource || existingKind === 'slack_digest');
  if (isSlackSchedule) return 'slack_digest';

  return null;
}

export interface LoadLegacyMultiSourceLookupsInput {
  pool: pg.Pool;
  userId: string;
  services: readonly string[];
  prevSources?: ReadonlyArray<{ service?: string }> | null;
  gmailOAuthClientId?: string;
  encryptionKey?: string;
  workspaceMode: 'legacy' | 'personal' | 'organization';
  workspaceId: string | null;
  loadGithubLookup: (pool: pg.Pool, userId: string) => Promise<any>;
  jiraConnection?: (userId: string, workspaceId: string | null) => Promise<any>;
}

/**
 * Loads optional legacy multi-source digest lookups (Gmail, GitHub, Jira) during
 * reauthorization of legacy `slack_digest` / `telegram_digest` schedules.
 */
export async function loadLegacyMultiSourceDigestLookups(
  input: LoadLegacyMultiSourceLookupsInput,
): Promise<{
  gmailBinding: Awaited<ReturnType<typeof loadGmailDigestBinding>> | null;
  githubLookup: any;
  jiraLookup: any;
}> {
  const needsGmail =
    input.services.includes('gmail') ||
    Boolean(input.prevSources?.some((s) => s.service === 'gmail'));
  const needsGithub = input.services.includes('github');
  const needsJira = input.services.includes('myjira') && input.workspaceMode === 'organization';

  const [gmailBinding, githubLookup, jiraLookup] = await Promise.all([
    needsGmail
      ? loadGmailDigestBinding(
          input.pool,
          input.userId,
          input.gmailOAuthClientId,
          input.encryptionKey,
        )
      : Promise.resolve(null),
    needsGithub ? input.loadGithubLookup(input.pool, input.userId) : Promise.resolve(null),
    needsJira && input.jiraConnection
      ? input.jiraConnection(input.userId, input.workspaceId)
      : Promise.resolve(null),
  ]);

  return { gmailBinding, githubLookup, jiraLookup };
}
