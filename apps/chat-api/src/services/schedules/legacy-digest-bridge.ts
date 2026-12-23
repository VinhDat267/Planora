import type { SlackDigestConfig, TelegramDigestConfig } from '@wap/tool-schemas';

export const LEGACY_DIGEST_KINDS = [
  'sheets_digest',
  'calendar_digest',
  'github_digest',
  'trello_digest',
  'notion_digest',
  'myjira_digest',
  'telegram_digest',
  'slack_digest',
] as const;

export type LegacyDigestKind = (typeof LEGACY_DIGEST_KINDS)[number];

const LEGACY_DIGEST_KIND_SET: ReadonlySet<string> = new Set(LEGACY_DIGEST_KINDS);

export type ScheduleRouteDecision =
  | { route: 'plan'; kind: 'plan' }
  | { route: 'generic'; kind: 'digest' }
  | { route: 'legacy'; kind: LegacyDigestKind }
  | { route: 'unknown'; kind: string };

export function isLegacyDigestKind(kind: unknown): kind is LegacyDigestKind {
  return typeof kind === 'string' && LEGACY_DIGEST_KIND_SET.has(kind);
}

/**
 * Explicit routing table for persisted `schedules.kind` values.
 * Only `'plan'` may invoke the planner; `'digest'` routes to the V1 generic digest runner;
 * the 8 legacy `*_digest` kinds route through this bridge; anything else fails closed.
 */
export function resolveScheduleRoute(kind: unknown): ScheduleRouteDecision {
  if (kind === 'plan') {
    return { route: 'plan', kind: 'plan' };
  }
  if (kind === 'digest') {
    return { route: 'generic', kind: 'digest' };
  }
  if (isLegacyDigestKind(kind)) {
    return { route: 'legacy', kind };
  }
  return { route: 'unknown', kind: typeof kind === 'string' ? kind : '' };
}

/**
 * Preserves legacy tick pause-after-3-unapproved-plans eligibility:
 * `'plan'`, `'sheets_digest'`, and `'calendar_digest'` retain the historical check,
 * while `'digest'` and the other 6 legacy digest kinds skip it.
 */
export function usesUnapprovedPlanPausePolicy(kind: unknown): boolean {
  return kind === 'plan' || kind === 'sheets_digest' || kind === 'calendar_digest';
}

/**
 * Preserves legacy pre-run 3-consecutive-failure pause check for `'calendar_digest'`.
 */
export function usesPreRunThreeFailurePausePolicy(kind: unknown): boolean {
  return kind === 'calendar_digest';
}

/**
 * Checks whether a legacy digest schedule is blocked by the G2A Jira LLM egress kill-switch.
 * Covers both single-source `myjira_digest` and multi-source `telegram_digest` / `slack_digest`.
 */
export function isLegacyJiraEgressBlocked(input: {
  kind: LegacyDigestKind;
  services?: readonly string[];
  digestConfig: unknown;
  jiraLlmEgressEnabled?: boolean;
}): boolean {
  if (input.jiraLlmEgressEnabled !== false) {
    return false;
  }
  if (input.kind === 'myjira_digest') {
    return true;
  }
  if (input.kind !== 'telegram_digest' && input.kind !== 'slack_digest') {
    return false;
  }
  if (input.services?.includes('myjira')) {
    return true;
  }
  const multiSources =
    input.kind === 'telegram_digest'
      ? (input.digestConfig as TelegramDigestConfig | null)?.sources
      : (input.digestConfig as SlackDigestConfig | null)?.sources;
  return (
    Array.isArray(multiSources) &&
    multiSources.some(
      (source) =>
        source?.service === 'myjira' ||
        (typeof source?.tool === 'string' && source.tool.startsWith('myjira.')),
    )
  );
}

export interface LegacyDigestDispatchHandlers {
  sheets_digest: () => Promise<void>;
  calendar_digest: () => Promise<void>;
  github_digest: () => Promise<void>;
  trello_digest: () => Promise<void>;
  notion_digest: () => Promise<void>;
  myjira_digest: () => Promise<void>;
  telegram_digest: () => Promise<void>;
  slack_digest: () => Promise<void>;
}

/**
 * Dispatches one of the 8 legacy `*_digest` kinds to its designated handler.
 * Never transforms persisted schedule rows or configs.
 */
export async function dispatchLegacyDigest(
  kind: LegacyDigestKind,
  handlers: LegacyDigestDispatchHandlers,
): Promise<void> {
  switch (kind) {
    case 'sheets_digest':
      await handlers.sheets_digest();
      return;
    case 'calendar_digest':
      await handlers.calendar_digest();
      return;
    case 'github_digest':
      await handlers.github_digest();
      return;
    case 'trello_digest':
      await handlers.trello_digest();
      return;
    case 'notion_digest':
      await handlers.notion_digest();
      return;
    case 'myjira_digest':
      await handlers.myjira_digest();
      return;
    case 'telegram_digest':
      await handlers.telegram_digest();
      return;
    case 'slack_digest':
      await handlers.slack_digest();
      return;
  }
}
