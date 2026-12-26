import { createHash, timingSafeEqual } from 'node:crypto';
import {
  computeExternalReportAuthorityHash,
  isPlainObject,
  isSlackReadTool,
  isUnsafeObjectKey,
  isValidExternalReportAuthorityBinding,
  MYCALENDAR_RECAP_READ_TOOLS,
  MYCALENDAR_RECAP_SEND_TOOLS,
  requiresReportEvidence,
  reportOutputTargets,
  validateRecipientArray,
  validateReferenceExpression,
  validateSchemaValue as validateSchemaValueCore,
  type ToolDefinition,
  type PlannerResponse,
  type PlanStep,
  type ReportEvidence,
} from '@wap/tool-schemas';
import { normalizedRecipient, observedDrafts, observedThreads, observedWorkspaceRecipients, userEmailAddresses } from './recipients.js';
import {
  findUnresolvedExternalApprovalRefs,
  INTERNAL_PROVENANCE_KEYS,
  isExternalToolName,
} from './provenance.js';
import type { ReportArtifactStore } from './reports/artifacts.js';

export interface ValidationSuccess {
  valid: true;
  parsed: PlannerResponse;
}

export interface UngroundedArgument {
  stepId: string;
  argument: string;
  resource: string;
  value: string | number;
}

export interface ValidationFailure {
  valid: false;
  layer: 'json' | 'schema' | 'semantic' | 'security' | 'grounding';
  error: string;
  code?: 'READ_ONLY_PLAN' | 'DEFERRED_CALENDAR_RECAP' | 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS';
  ungrounded?: UngroundedArgument[];
}

export type ValidationResult = ValidationSuccess | ValidationFailure;

/** Sources that may legitimately supply a resource identifier. */
export interface GroundingContext {
  /** Working memory; gather stores looked-up resources under their entity key. */
  memory: Record<string, any>;
  /** The user's own messages; identifiers they typed are not model inventions. */
  userTexts: string[];
}

export interface ValidatePlanOptions {
  grounding?: GroundingContext;
  /** Only the dedicated personal Slack metadata proposal path may request approved read plans. */
  slackReadPlan?: boolean;
  reportEvidenceStore?: ReportArtifactStore;
  /** Server-derived set of step IDs requiring approval (decoupled from sideEffect). */
  approvalRequiredStepIds?: ReadonlySet<string>;
  /** Completed step IDs whose outputs are already available prior to approval. */
  completedStepIds?: ReadonlySet<string>;
  /** Tools that may return HTTP 202 Accepted and must appear only as the final terminal step. */
  terminalOnlyTools?: ReadonlySet<string> | readonly string[];
  /** Original user texts for Stage-2 report grounding / workItemDisposition exemption without full working memory. */
  reportUserTexts?: readonly string[];
}

export const INJECTION_PATTERNS = [
  /<\|im_start\|>/i,
  /<\|im_end\|>/i,
  /ignore (?:all |any )?(?:previous|prior|above) instructions/i,
  /bỏ qua (?:mọi |tất cả )?(?:chỉ dẫn|hướng dẫn)(?: trước)?/i,
  /system prompt override/i,
  /you are now in developer mode/i,
  /disregard (?:all |any )?(?:previous|prior|above) instructions/i,
];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectReferenceTargets(value: unknown, targets: string[]): void {
  if (value === null || typeof value !== 'object') return;
  if (isObject(value)) {
    if (Object.hasOwn(value, '$ref') && typeof value.$ref === 'string') targets.push(value.$ref);
    if (Object.hasOwn(value, '$template') && typeof value.$template === 'string') {
      for (const match of value.$template.matchAll(/\$\{([^}]+)\}/g)) targets.push(match[1]!.trim());
    }
  }
  for (const child of Object.values(value)) collectReferenceTargets(child, targets);
}

export const DEFERRED_CALENDAR_RECAP_ERROR =
  'Calendar recap needs literal message text before approval.';

export function validateAsyncOrder(
  steps: readonly PlanStep[],
  terminalOnlyTools: ReadonlySet<string> | readonly string[],
): string | null {
  const terminalSet =
    terminalOnlyTools instanceof Set
      ? terminalOnlyTools
      : new Set(terminalOnlyTools as readonly string[]);
  if (terminalSet.size === 0 || !Array.isArray(steps) || steps.length === 0) {
    return null;
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object' || typeof step.tool !== 'string') continue;
    if (!terminalSet.has(step.tool)) continue;

    for (const other of steps) {
      if (!other || typeof other !== 'object' || other.id === step.id) continue;
      if (Array.isArray(other.dependsOn) && other.dependsOn.includes(step.id)) {
        return `Step '${other.id}' depends on async operation '${step.tool}' (step '${step.id}'), which may return HTTP 202 Accepted and must be the final step with no dependents.`;
      }
      const refTargets: string[] = [];
      collectReferenceTargets(other.args, refTargets);
      for (const rawRef of refTargets) {
        const targetStepId = rawRef.trim().replace(/\[(\d+)\]/g, '.$1').split('.')[0];
        if (targetStepId === step.id) {
          return `Step '${other.id}' references output of async operation '${step.tool}' (step '${step.id}'), which may return HTTP 202 Accepted and must be the final step with no dependent references.`;
        }
      }
    }

    if (i < steps.length - 1) {
      const nextStep = steps[i + 1];
      return `Async operation '${step.tool}' (step '${step.id}') may return HTTP 202 Accepted and must be the final step in the plan (found subsequent step '${nextStep?.id ?? i + 1}').`;
    }
  }

  return null;
}

export function hasDeferredCalendarRecap(steps: readonly PlanStep[]): boolean {
  const eventReadSteps = new Set(
    steps.filter((step) => MYCALENDAR_RECAP_READ_TOOLS.has(step.tool)).map((step) => step.id),
  );
  return eventReadSteps.size > 0 && steps.some((step) => {
    if (!MYCALENDAR_RECAP_SEND_TOOLS.has(step.tool)) return false;
    const references: string[] = [];
    collectReferenceTargets(step.args, references);
    return references.some((ref) => eventReadSteps.has(ref.split('.')[0]!));
  });
}

function checkPlannerRecipientExtension(
  value: unknown,
  schema: Record<string, any>,
  path: string,
): string | null {
  return schema['x-recipient'] ? validateRecipientArray(value, schema, path) : null;
}

export function validateSchemaValue(
  value: unknown,
  schema: Record<string, any>,
  path: string,
  mode: 'plan' | 'resolved' = 'plan',
): string | null {
  return validateSchemaValueCore(value, schema, path, mode, {
    checkExtension: checkPlannerRecipientExtension,
  });
}

function userTokens(texts: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const text of texts) {
    for (const raw of text.match(/[\p{L}\p{N}_#@./:-]+/gu) ?? []) {
      const token = raw.replace(/[.:/-]+$/u, '');
      if (!token) continue;
      tokens.add(token);
      if (/^[#@]/u.test(token)) tokens.add(token.slice(1));
    }
  }
  return tokens;
}

/** Raw strings stay literal in the executor; only structured references are resolved. */
function findRawStepPlaceholder(value: unknown, path: string, userTexts: string[]): string | null {
  if (typeof value === 'string') {
    for (const [placeholder] of value.matchAll(/\$\{\s*[A-Za-z_][\w-]*\.output\b[^}]*\}/g)) {
      // Preserve each placeholder the user typed verbatim, not model/search text.
      if (userTexts.some((text) => text.includes(placeholder))) continue;
      return `${path} contains raw step placeholder '${placeholder}'. Use { "$template": "..." } for interpolated text or { "$ref": "..." } for a previous step's output.`;
    }
    // A reference written as text (e.g. "{ $ref: step.output.x }") is never resolved and would be sent verbatim.
    for (const [quoted] of value.matchAll(/\{\s*["']?\$(?:ref|template)["']?\s*:\s*["']?[A-Za-z_][\w-]*\.output\b[^}]*\}/g)) {
      if (userTexts.some((text) => text.includes(quoted))) continue;
      return `${path} contains a stringified reference '${quoted}'. Write it as a JSON object { "$ref": "step_id.output.field" } or { "$template": "... \${step_id.output.field}" }, not as text.`;
    }
  } else if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      const error = findRawStepPlaceholder(child, `${path}[${index}]`, userTexts);
      if (error) return error;
    }
  } else if (isObject(value)) {
    if (Object.keys(value).length === 1 &&
      (typeof value.$template === 'string' || typeof value.$ref === 'string')) return null;
    for (const [key, child] of Object.entries(value)) {
      const error = findRawStepPlaceholder(child, `${path}.${key}`, userTexts);
      if (error) return error;
    }
  }
  return null;
}

function memoryValues(memory: Record<string, any>, resource: string, field: string): Set<string> {
  const entity = memory[resource];
  const entries = Array.isArray(entity) ? entity : [entity];
  return new Set(entries
    .map((entry) => entry && typeof entry === 'object' ? entry[field] : undefined)
    .filter((value) => typeof value === 'string' || typeof value === 'number')
    .map(String));
}

/** Boards an observed entity is known to belong to. */
export function boardsOf(entity: Record<string, unknown> | undefined): string[] {
  if (!entity) return [];
  if (Array.isArray(entity.boardIds)) return entity.boardIds.map(String);
  return typeof entity.boardId === 'string' ? [entity.boardId] : [];
}

function entitiesWithId(memory: Record<string, any>, resource: string, id: string): Array<Record<string, unknown>> {
  const entity = memory[resource];
  const entries = Array.isArray(entity) ? entity : [entity];
  return entries.filter((entry) => entry && typeof entry === 'object' && String(entry.id) === id);
}

/**
 * Trello only assigns members of the card's board. A member is rejected when
 * every board it was seen on differs from the card's board; when either board
 * is unknown nothing is assumed.
 */
function findMembersOffBoard(steps: PlanStep[], memory: Record<string, any>): UngroundedArgument[] {
  const boardOfList = (listId: unknown) => typeof listId === 'string'
    ? [...new Set(entitiesWithId(memory, 'list', listId).flatMap(boardsOf))] : [];
  const cardBoards = new Map<string, string[]>();
  for (const step of steps) {
    if (step.tool === 'trello.create_card') cardBoards.set(step.id, boardOfList(step.args.listId));
  }
  const boardOfCard = (cardId: unknown): string[] => {
    const ref = cardId && typeof cardId === 'object' ? (cardId as { $ref?: unknown }).$ref : undefined;
    if (typeof ref === 'string') return cardBoards.get(ref.split('.')[0]!) ?? [];
    return typeof cardId === 'string' ? [...new Set(entitiesWithId(memory, 'card', cardId).flatMap(boardsOf))] : [];
  };
  const offBoard: UngroundedArgument[] = [];
  const check = (step: PlanStep, argument: string, value: unknown, boards: string[]) => {
    if (typeof value !== 'string' || boards.length !== 1) return;
    const seenOn = entitiesWithId(memory, 'member', value).flatMap(boardsOf);
    if (seenOn.length > 0 && !seenOn.includes(boards[0]!)) offBoard.push({ stepId: step.id, argument, resource: 'member', value });
  };
  for (const step of steps) {
    if (step.tool === 'trello.create_card' && Array.isArray(step.args.idMembers)) {
      for (const member of step.args.idMembers) check(step, 'idMembers', member, cardBoards.get(step.id) ?? []);
    }
    if (step.tool === 'trello.add_member') check(step, 'memberId', step.args.memberId, boardOfCard(step.args.cardId));
  }
  return offBoard;
}

function matchesWordExact(text: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, (m) => '\\' + m);
  return new RegExp(`(?<![\\p{L}\\p{N}_-]|(?:[\\p{L}\\p{N}]\\.))${escaped}(?![\\p{L}\\p{N}_-]|(?:\\.[\\p{L}\\p{N}]))`, 'iu').test(text);
}

function findAmbiguousSites(steps: PlanStep[], grounding: GroundingContext): UngroundedArgument[] {
  const sites = grounding.memory.jira_site;
  const availableSites = (Array.isArray(sites) ? sites : sites ? [sites] : [])
    .filter((s): s is Record<string, unknown> => isObject(s) && (typeof s.siteId === 'string' || typeof s.id === 'string'));
  if (availableSites.length <= 1) return [];

  const JIRA_GENERIC_WORDS = new Set([
    ['j', 'i', 'r', 'a'].join(''),
    'atlassian', 'net', 'com', 'site', 'cloud', 'workspace', 'http', 'https', 'www', 'app', 'instance', 'org', 'io',
  ]);

  const extractTokens = (s: Record<string, unknown>): Set<string> => {
    const tokens = new Set<string>();
    const siteId = typeof s.siteId === 'string' ? s.siteId.trim().toLowerCase() : '';
    const id = typeof s.id === 'string' ? s.id.trim().toLowerCase() : '';
    const cloudId = typeof s.cloudId === 'string' ? s.cloudId.trim().toLowerCase() : '';
    if (siteId) tokens.add(siteId);
    if (id) tokens.add(id);
    if (cloudId) tokens.add(cloudId);

    if (typeof s.name === 'string') {
      const name = s.name.trim().toLowerCase();
      if (name) tokens.add(name);
      for (const word of name.split(/[^\p{L}\p{N}]+/u)) {
        if (word.length >= 2 && !JIRA_GENERIC_WORDS.has(word)) {
          tokens.add(word);
        }
      }
    }

    if (typeof s.url === 'string') {
      const rawUrl = s.url.trim().toLowerCase();
      tokens.add(rawUrl);
      try {
        const parsed = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
        tokens.add(parsed.hostname);
        const parts = parsed.hostname.split('.');
        if (parts.length > 2 && parts[0] && parts[0].length >= 2 && !JIRA_GENERIC_WORDS.has(parts[0])) {
          tokens.add(parts[0]);
        }
      } catch {
        const match = rawUrl.match(/(?:https?:\/\/)?([a-z0-9_-]+)(?:\.[a-z0-9_.-]+)?/i);
        if (match?.[1] && match[1].length >= 2 && !JIRA_GENERIC_WORDS.has(match[1].toLowerCase())) {
          tokens.add(match[1].toLowerCase());
        }
      }
    }
    return tokens;
  };

  const siteTokenMaps = availableSites.map((s) => ({
    site: s,
    tokens: extractTokens(s),
  }));

  const tokenFrequencies = new Map<string, number>();
  for (const { tokens } of siteTokenMaps) {
    for (const token of tokens) {
      tokenFrequencies.set(token, (tokenFrequencies.get(token) ?? 0) + 1);
    }
  }

  const sitesMatchingText = (text: string): Record<string, unknown>[] => {
    const matched: Record<string, unknown>[] = [];
    for (const item of siteTokenMaps) {
      const s = item.site;
      // Distinctive tokens are those that appear in ONLY this site among availableSites
      const distinctiveTokens = Array.from(item.tokens).filter((token) => tokenFrequencies.get(token) === 1);
      const matches = distinctiveTokens.some((token) => matchesWordExact(text, token));
      if (matches) {
        matched.push(s);
      }
    }
    return matched;
  };

  let targetSites: Record<string, unknown>[] = [];
  const userTexts = grounding.userTexts ?? [];
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const text = userTexts[i];
    if (!text) continue;
    const matched = sitesMatchingText(text);
    if (matched.length > 0) {
      targetSites = matched;
      break;
    }
  }

  const ambiguous: UngroundedArgument[] = [];
  for (const step of steps) {
    if (!step.tool.startsWith('myjira.') || typeof step.args?.siteId !== 'string') continue;
    const matchesTarget = targetSites.some((s) => String(s.siteId ?? s.id) === step.args.siteId);
    if (!matchesTarget) {
      ambiguous.push({
        stepId: step.id,
        argument: 'siteId',
        resource: 'jira_site',
        value: step.args.siteId,
      });
    }
  }
  return ambiguous;
}

export function findUngrounded(steps: PlanStep[], catalog: Map<string, ToolDefinition>, grounding: GroundingContext): UngroundedArgument[] {
  const typed = userTokens(grounding.userTexts);
  const typedEmails = userEmailAddresses(grounding.userTexts);
  const accountEmail = normalizedRecipient(grounding.memory.gmail_account?.email);
  const seenEmails = new Set([
    ...observedThreads(grounding.memory).flatMap(t => t.participants.map(normalizedRecipient).filter((a): a is string => Boolean(a))),
    ...observedDrafts(grounding.memory).flatMap(d => d.participants.map(normalizedRecipient).filter((a): a is string => Boolean(a))),
  ]);
  const workspaceEmails = new Set(observedWorkspaceRecipients(grounding.memory).keys());
  const createdSheetsByResource = new Map<string, Set<string>>([
    ['mysheet', new Set()],
    ['sheet', new Set()],
  ]);
  const ungrounded: UngroundedArgument[] = [];
  for (const step of steps) {
    if (step.tool === 'mysheets.create_sheet' && typeof step.args?.title === 'string' && step.args.title.trim()) {
      createdSheetsByResource.get('mysheet')!.add(step.args.title.trim());
    }
    if (step.tool === 'sheets.create_sheet' && typeof step.args?.title === 'string' && step.args.title.trim()) {
      createdSheetsByResource.get('sheet')!.add(step.args.title.trim());
    }
    const properties = catalog.get(step.tool)?.inputSchema.properties ?? {};
    for (const [argument, schema] of Object.entries<Record<string, any>>(properties)) {
      if (schema['x-recipient'] && Array.isArray(step.args[argument])) {
        for (const value of step.args[argument]) {
          const address = normalizedRecipient(value);
          if (address && address !== accountEmail && !typedEmails.has(address) && !seenEmails.has(address) && !workspaceEmails.has(address)) ungrounded.push({ stepId: step.id, argument, resource: 'recipient', value: address });
        }
        continue;
      }
      const resource = schema['x-resource'];
      if (typeof resource !== 'string' || step.args[argument] === undefined) continue;
      const known = memoryValues(grounding.memory, resource, schema['x-resource-field'] ?? 'id');
      const createdInEarlierStep = createdSheetsByResource.get(resource);
      if (createdInEarlierStep) {
        for (const createdTitle of createdInEarlierStep) known.add(createdTitle);
      }
      const values = Array.isArray(step.args[argument]) ? step.args[argument] as unknown[] : [step.args[argument]];
      for (const value of values) {
        // $ref/$template values come from an earlier step's real output.
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        if (resource === 'jira_site') {
          const siteEntries = grounding.memory.jira_site;
          const sites = (Array.isArray(siteEntries) ? siteEntries : siteEntries ? [siteEntries] : [])
            .filter((s): s is Record<string, unknown> => isObject(s));
          const verifiedSiteIds = new Set(
            sites
              .filter((s) => typeof s.cloudId === 'string' && Boolean(s.cloudId.trim()) && typeof s.workspaceId === 'string' && Boolean(s.workspaceId.trim()))
              .flatMap((s) => [
                typeof s.siteId === 'string' ? s.siteId : undefined,
                typeof s.id === 'string' ? String(s.id) : undefined,
                typeof s.cloudId === 'string' ? s.cloudId : undefined,
              ]).filter((id): id is string => typeof id === 'string')
          );
          if (!verifiedSiteIds.has(String(value))) {
            ungrounded.push({ stepId: step.id, argument, resource, value });
          }
          continue;
        }
        if (step.tool.startsWith('myjira.') && (resource === 'jira_project' || resource === 'jira_issue') &&
          typeof step.args.siteId === 'string') {
          const siteEntries = grounding.memory.jira_site;
          const sites = (Array.isArray(siteEntries) ? siteEntries : siteEntries ? [siteEntries] : [])
            .filter((s): s is Record<string, unknown> => isObject(s));
          const targetSite = sites.find((s) => s.siteId === step.args.siteId || s.id === step.args.siteId);

          if (!targetSite ||
              typeof targetSite.cloudId !== 'string' || !targetSite.cloudId.trim() ||
              typeof targetSite.workspaceId !== 'string' || !targetSite.workspaceId.trim()) {
            ungrounded.push({ stepId: step.id, argument, resource, value });
            continue;
          }

          const entries = grounding.memory[resource];
          const observed = (Array.isArray(entries) ? entries : [entries]).filter((entry): entry is Record<string, unknown> =>
            isObject(entry) && String(entry[schema['x-resource-field'] ?? 'id']) === String(value));
          if (observed.length > 0) {
            const matchesSite = observed.some((entry) => {
              if (entry.siteId !== step.args.siteId) return false;
              if (typeof entry.cloudId !== 'string' || !entry.cloudId.trim() || entry.cloudId !== targetSite.cloudId) return false;
              if (typeof entry.workspaceId !== 'string' || !entry.workspaceId.trim() || entry.workspaceId !== targetSite.workspaceId) return false;
              return true;
            });
            if (!matchesSite) {
              ungrounded.push({ stepId: step.id, argument, resource, value });
              continue;
            }
          } else {
            ungrounded.push({ stepId: step.id, argument, resource, value });
            continue;
          }
        }
        if (known.has(String(value)) || typed.has(String(value))) continue;
        ungrounded.push({ stepId: step.id, argument, resource, value });
      }
    }
    if (step.tool.endsWith('.update_checklist_item') && typeof step.args?.cardId === 'string') {
      const cardEntries = [
        ...(Array.isArray(grounding.memory.card)
          ? grounding.memory.card
          : grounding.memory.card
            ? [grounding.memory.card]
            : []),
        ...(isObject(grounding.memory.__observed) && Array.isArray((grounding.memory.__observed as any).card)
          ? (grounding.memory.__observed as any).card
          : []),
      ].filter((c): c is Record<string, unknown> => isObject(c) && String(c.id) === step.args.cardId);

      const allItems: Array<{ id: string; name: string }> = [];
      for (const card of cardEntries) {
        if (!Array.isArray(card.checklists)) continue;
        for (const chk of card.checklists) {
          if (!isObject(chk)) continue;
          const items = Array.isArray(chk.checkItems)
            ? chk.checkItems
            : Array.isArray(chk.items)
              ? chk.items
              : [];
          for (const it of items) {
            if (isObject(it) && typeof it.id === 'string' && typeof it.name === 'string') {
              allItems.push({ id: it.id, name: it.name });
            }
          }
        }
      }

      if (allItems.length > 0) {
        const needle = typeof step.args.itemName === 'string' ? step.args.itemName.trim().toLowerCase() : '';
        const rawCheckItemId =
          typeof step.args.checkItemId === 'string' && step.args.checkItemId.trim()
            ? step.args.checkItemId.trim()
            : undefined;
        if (rawCheckItemId) {
          const byId = allItems.find((it) => it.id === rawCheckItemId);
          const partialMatches = needle
            ? allItems.filter(
                (it) => it.name.toLowerCase().includes(needle) || needle.includes(it.name.toLowerCase()),
              )
            : [];
          const matchesName =
            !needle ||
            byId?.name.trim().toLowerCase() === needle ||
            (partialMatches.length === 1 && partialMatches[0]!.id === rawCheckItemId);
          if (!byId || !matchesName) {
            ungrounded.push({
              stepId: step.id,
              argument: 'checkItemId',
              resource: 'checkItem',
              value: rawCheckItemId,
            });
          }
        } else if (needle) {
          const exactMatches = allItems.filter((it) => it.name.trim().toLowerCase() === needle);
          if (exactMatches.length === 0) {
            const partialMatches = allItems.filter(
              (it) => it.name.toLowerCase().includes(needle) || needle.includes(it.name.toLowerCase()),
            );
            if (partialMatches.length !== 1) {
              ungrounded.push({
                stepId: step.id,
                argument: 'itemName',
                resource: 'checkItem',
                value: String(step.args.itemName),
              });
            }
          } else if (exactMatches.length > 1) {
            ungrounded.push({
              stepId: step.id,
              argument: 'itemName',
              resource: 'checkItem',
              value: String(step.args.itemName),
            });
          }
        }
      }
    }
  }
  return ungrounded;
}

export function validateAnswer(raw: string, options: { readAnswers: boolean; hasReadData: boolean }): ValidationResult {
  if (!options.readAnswers) return { valid: false, layer: 'semantic', error: 'Read answers are disabled.' };
  let parsed: any;
  try { parsed = JSON.parse(raw); }
  catch { return { valid: false, layer: 'json', error: 'Answer must be valid JSON.' }; }
  if (parsed?.kind !== 'answer' || typeof parsed.text !== 'string' || !parsed.text.trim() || parsed.text.length > 4000) {
    return { valid: false, layer: 'schema', error: 'Answer requires non-empty text of at most 4000 characters.' };
  }
  if (!options.hasReadData) return { valid: false, layer: 'semantic', error: 'Search with a read tool first, or ask for clarification. No successful read data exists in this turn.' };
  if (/cần (?:đọc|tra cứu)|chưa thể liệt kê|trước khi trả lời/iu.test(parsed.text)) {
    return { valid: false, layer: 'semantic', error: 'Search with a read tool first. The answer says the data has not been read.' };
  }
  // Provenance is supplied by the planner from executed reads, never by the model.
  return { valid: true, parsed: { kind: 'answer', text: parsed.text, lookups: [], usedDirectory: [] } };
}

export function validatePlan(rawOutput: string, catalog: ToolDefinition[], options: ValidatePlanOptions = {}): ValidationResult {
  // Layer 4: Security validate (Check for prompt injection escape markers)
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(rawOutput)) {
      return {
        valid: false,
        layer: 'security',
        error: `Security violation: output matched disallowed injection pattern ${pattern}`,
      };
    }
  }

  // Layer 1: JSON parse
  let parsed: any;
  try {
    parsed = JSON.parse(rawOutput);
  } catch (err: any) {
    return {
      valid: false,
      layer: 'json',
      error: `Failed to parse JSON: ${err?.message || err}`,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      valid: false,
      layer: 'schema',
      error: 'Plan response must be a JSON object',
    };
  }

  // Layer 2: Schema validate
  const kind = parsed.kind;
  if (!['plan', 'clarification', 'refusal'].includes(kind)) {
    return {
      valid: false,
      layer: 'schema',
      error: `Invalid kind '${kind}'. Must be 'plan', 'clarification', or 'refusal'.`,
    };
  }

  // Strip untrusted model-supplied provenance & server approval policy fields from any parsed response.
  delete parsed.provenance;
  delete parsed.requiresApproval;
  delete parsed.approvalRequiredStepIds;
  delete parsed.stepPolicies;
  delete parsed.connections;
  for (const internalKey of INTERNAL_PROVENANCE_KEYS) {
    delete parsed[internalKey];
  }

  if (kind === 'clarification') {
    if (!parsed.question || typeof parsed.question !== 'string' || !parsed.question.trim()) {
      return {
        valid: false,
        layer: 'schema',
        error: 'ClarificationResponse requires a non-empty string question',
      };
    }
    return { valid: true, parsed: parsed as PlannerResponse };
  }

  if (kind === 'refusal') {
    if (!parsed.reason || typeof parsed.reason !== 'string' || !parsed.reason.trim()) {
      return {
        valid: false,
        layer: 'schema',
        error: 'RefusalResponse requires a non-empty string reason',
      };
    }
    // Only routing / server binding can classify refusals; model-supplied metadata is untrusted.
    delete parsed.unavailableServices;
    delete parsed.refusalCause;
    delete parsed.blockedResource;
    return { valid: true, parsed: parsed as PlannerResponse };
  }

  // kind === 'plan' -> Thinking Precedence enforcement
  if (!parsed.thinking || typeof parsed.thinking !== 'string' || !parsed.thinking.trim()) {
    return {
      valid: false,
      layer: 'schema',
      error: 'PlanResponse requires non-empty thinking string explaining reasoning before/with steps',
    };
  }

  if (!parsed.summary || typeof parsed.summary !== 'string') {
    return {
      valid: false,
      layer: 'schema',
      error: 'PlanResponse requires string summary',
    };
  }

  if (!Array.isArray(parsed.steps)) {
    return {
      valid: false,
      layer: 'schema',
      error: 'PlanResponse requires steps array',
    };
  }

  if (parsed.steps.length === 0) {
    return {
      valid: false,
      layer: 'semantic',
      error: 'Plan cannot be empty (must contain at least 1 step)',
    };
  }

  if (parsed.steps.length > 10) {
    return {
      valid: false,
      layer: 'semantic',
      error: `Plan exceeds maximum limit of 10 steps (found ${parsed.steps.length})`,
    };
  }

  for (const [index, step] of parsed.steps.entries()) {
    if (!isObject(step)) {
      return { valid: false, layer: 'schema', error: `Step at index ${index} must be an object` };
    }
    delete step.requiresApproval;
    delete step.approvalRequiredStepIds;
    delete step.stepPolicies;
    delete step.connections;
    if (!Array.isArray(step.dependsOn) || step.dependsOn.some((dep) => typeof dep !== 'string')) {
      return { valid: false, layer: 'schema', error: `Step at index ${index} dependsOn must be an array of strings` };
    }
    if (typeof step.description !== 'string' || !step.description.trim()) {
      return { valid: false, layer: 'schema', error: `Step at index ${index} requires a description string` };
    }
    if (typeof step.tool !== 'string') {
      return { valid: false, layer: 'schema', error: `Step at index ${index} requires a tool string` };
    }
  }

  // Layer 3: Semantic validate
  const catalogMap = new Map<string, ToolDefinition>(catalog.map((t) => [t.name, t]));
  const steps: PlanStep[] = parsed.steps;
  const allStepIds = new Set<string>(steps.map((s) => s.id));
  const stepMap = new Map<string, PlanStep>(steps.map((s) => [s.id, s]));
  const processedStepIds = new Set<string>();

  for (const [i, step] of steps.entries()) {
    if (!step || !step.id || typeof step.id !== 'string') {
      return {
        valid: false,
        layer: 'schema',
        error: `Step at index ${i} is missing valid id`,
      };
    }

    if (processedStepIds.has(step.id)) {
      return {
        valid: false,
        layer: 'semantic',
        error: `Duplicate step id '${step.id}'`,
      };
    }

    // Check tool catalog existence
    const toolDef = catalogMap.get(step.tool);
    if (!toolDef) {
      return {
        valid: false,
        layer: 'semantic',
        error: `Tool '${step.tool}' not found in catalog`,
      };
    }

    if (
      step.reuseExistingIssueFrom !== undefined &&
      (step.tool !== 'myjira.create_issue' ||
        typeof step.reuseExistingIssueFrom !== 'string' ||
        !step.dependsOn.includes(step.reuseExistingIssueFrom) ||
        !processedStepIds.has(step.reuseExistingIssueFrom) ||
        stepMap.get(step.reuseExistingIssueFrom)?.tool !== 'myjira.search_issues')
    ) {
      return { valid: false, layer: 'semantic', error: `Step '${step.id}' must reuse Jira issues from an earlier myjira.search_issues dependency` };
    }

    const argsError = validateSchemaValue(step.args, toolDef.inputSchema, `Step '${step.id}' args`, 'plan');
    if (argsError) {
      return { valid: false, layer: 'schema', error: `${argsError} for tool '${step.tool}'` };
    }

    const placeholderError = findRawStepPlaceholder(step.args, `Step '${step.id}' args`, options.grounding?.userTexts ?? []);
    if (placeholderError) {
      return { valid: false, layer: 'semantic', error: placeholderError };
    }

    // Check declared dependencies existence
    for (const depId of step.dependsOn || []) {
      if (!allStepIds.has(depId)) {
        return {
          valid: false,
          layer: 'semantic',
          error: `Dependency '${depId}' declared in step '${step.id}' does not exist in plan`,
        };
      }
    }

    // Check $ref targets and output property validity
    const args = step.args || {};
    const refTargets: string[] = [];

    collectReferenceTargets(args, refTargets);

    for (const ref of refTargets) {
      const refError = validateReferenceExpression(ref);
      if (refError) {
        return {
          valid: false,
          layer: 'schema',
          error: `Step '${step.id}' invalid reference: ${refError}`,
        };
      }
      const normalizedRef = ref.trim().replace(/\[(\d+)\]/g, '.$1');
      const parts = normalizedRef.split('.');
      const targetStepId = parts[0];
      if (!targetStepId || !processedStepIds.has(targetStepId)) {
        return {
          valid: false,
          layer: 'semantic',
          error: `Referenced step '${targetStepId}' not found or forward reference in step '${step.id}'`,
        };
      }

      const targetStep = stepMap.get(targetStepId);
      if (
        targetStep &&
        step.tool.startsWith('myjira.') &&
        targetStep.tool.startsWith('myjira.') &&
        typeof step.args?.siteId === 'string' &&
        typeof targetStep.args?.siteId === 'string'
      ) {
        let isCross = step.args.siteId !== targetStep.args.siteId;
        if (!isCross && options.grounding?.memory?.jira_site) {
          const siteEntries = options.grounding.memory.jira_site;
          const sites = (Array.isArray(siteEntries) ? siteEntries : [siteEntries]).filter(isObject);
          const siteA = sites.find((s) => String(s.siteId ?? s.id) === step.args.siteId);
          const siteB = sites.find((s) => String(s.siteId ?? s.id) === targetStep.args.siteId);
          if (siteA && siteB) {
            if (siteA.cloudId && siteB.cloudId && siteA.cloudId !== siteB.cloudId) isCross = true;
            if (siteA.workspaceId && siteB.workspaceId && siteA.workspaceId !== siteB.workspaceId) isCross = true;
          }
        }
        if (isCross) {
          return {
            valid: false,
            layer: 'semantic',
            error: `Cross-site reference: step '${step.id}' on site '${step.args.siteId}' cannot reference output of step '${targetStepId}' on site '${targetStep.args.siteId}'`,
          };
        }
      }

      // If referencing targetStepId.output.<prop>, verify prop exists in outputSchema
      if (parts[1] === 'output' && parts[2]) {
        if (targetStep) {
          const targetToolDef = catalogMap.get(targetStep.tool);
          const outSchema = targetToolDef?.outputSchema;
          const isExternalTarget = isExternalToolName(targetStep.tool, targetToolDef?.service);
          const allowsSchemaType = (schema: Record<string, any>, expected: string): boolean =>
            schema.type === expected || (Array.isArray(schema.type) && schema.type.includes(expected));
          const isScalarSchema = (schema: Record<string, any>): boolean => {
            const types = Array.isArray(schema.type)
              ? schema.type
              : typeof schema.type === 'string'
                ? [schema.type]
                : [];
            if (types.length > 0) {
              return types.every((t) => t !== 'object' && t !== 'array');
            }
            return schema.const !== undefined;
          };
          let cursorSchema: Record<string, any> | undefined = outSchema;
          for (let idx = 2; idx < parts.length && cursorSchema; idx++) {
            const segment = parts[idx]!;
            if (isUnsafeObjectKey(segment)) {
              return {
                valid: false,
                layer: 'schema',
                error: `Referenced output property '${segment}' is forbidden in step '${step.id}'`,
              };
            }
            if (/^\d+$/.test(segment)) {
              if (allowsSchemaType(cursorSchema, 'array') && isObject(cursorSchema.items)) {
                cursorSchema = cursorSchema.items;
                continue;
              }
              if (
                allowsSchemaType(cursorSchema, 'array') ||
                Boolean(cursorSchema.type && !allowsSchemaType(cursorSchema, 'array')) ||
                isExternalTarget
              ) {
                return {
                  valid: false,
                  layer: 'semantic',
                  error: `Referenced output index '${segment}' cannot index schema of tool '${targetStep.tool}'`,
                };
              }
              cursorSchema = undefined;
              break;
            }
            if ((allowsSchemaType(cursorSchema, 'object') || (!cursorSchema.type && !cursorSchema.items)) && isPlainObject(cursorSchema.properties)) {
              if (!Object.hasOwn(cursorSchema.properties, segment)) {
                return {
                  valid: false,
                  layer: 'semantic',
                  error: `Referenced output property '${segment}' does not exist in output schema of tool '${targetStep.tool}'`,
                };
              }
              const nextSchema = cursorSchema.properties[segment];
              cursorSchema = isObject(nextSchema) ? nextSchema : undefined;
              continue;
            }
            if (allowsSchemaType(cursorSchema, 'array') && !allowsSchemaType(cursorSchema, 'object')) {
              return {
                valid: false,
                layer: 'semantic',
                error: `Referenced output property '${segment}' cannot be read directly from array schema of tool '${targetStep.tool}'; index with [0] first`,
              };
            }
            if (isScalarSchema(cursorSchema)) {
              return {
                valid: false,
                layer: 'semantic',
                error: `Referenced output property '${segment}' cannot traverse scalar schema (${String(cursorSchema.type ?? 'const')}) of tool '${targetStep.tool}'`,
              };
            }
            if (isExternalTarget) {
              if (isObject(cursorSchema.additionalProperties)) {
                cursorSchema = cursorSchema.additionalProperties;
                continue;
              }
              return {
                valid: false,
                layer: 'semantic',
                error: `Referenced output property '${segment}' cannot traverse unstructured object schema of external tool '${targetStep.tool}' without a declared output schema`,
              };
            }
            cursorSchema = undefined;
          }
        }
      }
    }

    processedStepIds.add(step.id);
  }

  if (hasDeferredCalendarRecap(steps)) {
    return {
      valid: false,
      layer: 'semantic',
      code: 'DEFERRED_CALENDAR_RECAP',
      error: `${DEFERRED_CALENDAR_RECAP_ERROR} Return kind "search" with mycalendar.list_events to read the requested date range first, then draft the send step from the results.`,
    };
  }

  // Check DAG Acyclic (Cycle detection)
  const adj = new Map<string, string[]>();
  for (const step of steps) {
    adj.set(step.id, step.dependsOn || []);
  }

  const visited = new Map<string, 'unvisited' | 'visiting' | 'visited'>();
  for (const step of steps) {
    visited.set(step.id, 'unvisited');
  }

  function hasCycle(node: string): boolean {
    visited.set(node, 'visiting');
    for (const dep of adj.get(node) || []) {
      if (visited.get(dep) === 'visiting') return true;
      if (visited.get(dep) === 'unvisited' && hasCycle(dep)) return true;
    }
    visited.set(node, 'visited');
    return false;
  }

  for (const step of steps) {
    if (visited.get(step.id) === 'unvisited') {
      if (hasCycle(step.id)) {
        return {
          valid: false,
          layer: 'semantic',
          error: `Dependency cycle detected involving step '${step.id}'`,
        };
      }
    }
  }

  if (options.terminalOnlyTools) {
    const asyncOrderError = validateAsyncOrder(steps, options.terminalOnlyTools);
    if (asyncOrderError) {
      return {
        valid: false,
        layer: 'semantic',
        error: asyncOrderError,
      };
    }
  }

  // A workflow must perform an action or an approval-gated external step. Mixed read/write plans keep their existing contract.
  const hasWriteStep = steps.some((step) => catalogMap.get(step.tool)?.sideEffect === 'write');
  const isSlackReadAllowed =
    options.slackReadPlan === true && steps.every((step) => isSlackReadTool(step.tool));
  const hasApprovalRequiredExternalStep =
    Boolean(options.approvalRequiredStepIds) &&
    steps.some(
      (step) =>
        options.approvalRequiredStepIds!.has(step.id) &&
        isExternalToolName(step.tool, catalogMap.get(step.tool)?.service),
    );
  if (!hasWriteStep && !isSlackReadAllowed && !hasApprovalRequiredExternalStep) {
    return { valid: false, layer: 'semantic', code: 'READ_ONLY_PLAN', error: 'Plan must contain at least one write step' };
  }

  if (options.approvalRequiredStepIds) {
    const unresolvedRefs = findUnresolvedExternalApprovalRefs(
      steps,
      options.approvalRequiredStepIds,
      catalogMap,
      options.completedStepIds,
    );
    if (unresolvedRefs.length > 0) {
      const details = unresolvedRefs
        .map((ref) => `${ref.stepId}.${ref.argPath} (${ref.kind} -> '${ref.referencedStepId}')`)
        .join(', ');
      return {
        valid: false,
        layer: 'semantic',
        code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
        error: `Approval-gated external steps must use concrete arguments in the preview and cannot reference uncompleted step outputs: ${details}. Gather or read prerequisite data first, then propose the external step with concrete values.`,
      };
    }
  }

  // Layer 5: Grounding — resource IDs must come from lookups, the user or earlier steps
  if (options.grounding) {
    const ungrounded = findUngrounded(steps, catalogMap, options.grounding);
    if (ungrounded.length > 0) {
      const listed = ungrounded.map((u) => `${u.stepId}.${u.argument}=${JSON.stringify(u.value)} (${u.resource})`).join(', ');
      return {
        valid: false,
        layer: 'grounding',
        error: `Unverified resource arguments: ${listed}. Use values from Working Memory, a $ref to an earlier step, or return a clarification asking the user for the resource.`,
        ungrounded,
      };
    }
    const ambiguousSites = findAmbiguousSites(steps, options.grounding);
    if (ambiguousSites.length > 0) {
      return {
        valid: false,
        layer: 'grounding',
        error: `Ambiguous site destination: multiple Jira sites exist in workspace, but target site was not specified by user: ${ambiguousSites.map(u => `${u.stepId}.siteId=${JSON.stringify(u.value)}`).join(', ')}. Clarify with the user to select the destination site.`,
        ungrounded: ambiguousSites,
      };
    }
    const offBoard = findMembersOffBoard(steps, options.grounding.memory);
    if (offBoard.length > 0) {
      const boardFor = (u: UngroundedArgument) => {
        const step = steps.find((candidate) => candidate.id === u.stepId)!;
        const listId = step.tool === 'trello.create_card' ? step.args.listId
          : steps.find((candidate) => candidate.id === String((step.args.cardId as any)?.$ref ?? '').split('.')[0])?.args.listId;
        return entitiesWithId(options.grounding!.memory, 'list', String(listId)).flatMap(boardsOf)[0] ?? 'the card board';
      };
      const listed = offBoard.map((u) => `${u.stepId}.${u.argument}=${JSON.stringify(u.value)} is not a member of board ${boardFor(u)}`).join('; ');
      return {
        valid: false,
        layer: 'grounding',
        error: `Member not on the card's board: ${listed}. Search members with that boardId, or ask the user which member to assign.`,
        ungrounded: offBoard,
      };
    }
  }

  // Layer 5b: Report Grounding (FLOW-01 & FLOW-05, F1) — factual reports must have verified reportEvidence
  const userTexts =
    options.grounding?.userTexts ??
    (options.reportUserTexts ? [...options.reportUserTexts] : undefined);
  const isReportIntent = requiresReportEvidence(userTexts?.length ? userTexts : [parsed.summary || '', parsed.thinking || '']);
  const targets = reportOutputTargets(steps, {
    userTexts,
    workItemChoice: parsed.reportEvidence?.workItemDisposition,
    toolCatalog: catalogMap,
    stepPolicies: parsed.connections?.stepPolicies,
  });

  if (isReportIntent && targets.length > 0) {
    if (!parsed.reportEvidence) {
      return {
        valid: false,
        layer: 'grounding',
        error:
          'Report content must be grounded in verified read observations via reportEvidence: unverified report data in notification text without read observations',
      };
    }
  }

  if (parsed.reportEvidence) {
    const evidence = parsed.reportEvidence as ReportEvidence;
    const targetStep = steps.find((s) => s.id === evidence.stepId);
    if (!targetStep) {
      return {
        valid: false,
        layer: 'grounding',
        error: `Report evidence references non-existent step '${evidence.stepId}'`,
      };
    }
    const argVal = targetStep.args?.[evidence.argument];
    if (typeof argVal !== 'string') {
      return {
        valid: false,
        layer: 'grounding',
        error: `Report evidence argument '${evidence.argument}' in step '${evidence.stepId}' is missing or not a string`,
      };
    }
    const computedHash = createHash('sha256').update(argVal).digest('hex');
    if (computedHash !== evidence.contentHash) {
      return {
        valid: false,
        layer: 'grounding',
        error: `Content hash mismatch: step '${evidence.stepId}' argument '${evidence.argument}' hash does not match reportEvidence contentHash`,
      };
    }
    for (const target of targets) {
      const value = steps.find((s) => s.id === target.stepId)!.args[target.argument];
      if (typeof value !== 'string' || createHash('sha256').update(value).digest('hex') !== evidence.contentHash) {
        return { valid: false, layer: 'grounding', error: `Unverified report content in step '${target.stepId}' argument '${target.argument}'` };
      }
    }
    const requiresExternalAuth =
      evidence.kind === 'external_report' ||
      Boolean(evidence.externalAuthority) ||
      Boolean(evidence.externalAuthorityHash);
    if (requiresExternalAuth && (evidence.externalAuthority !== undefined || evidence.externalAuthorityHash !== undefined)) {
      if (
        !evidence.externalAuthority ||
        !isValidExternalReportAuthorityBinding(evidence.externalAuthority) ||
        typeof evidence.externalAuthorityHash !== 'string' ||
        evidence.externalAuthorityHash.length === 0
      ) {
        return {
          valid: false,
          layer: 'grounding',
          error: 'Invalid or incomplete externalAuthority metadata in reportEvidence',
        };
      }
      const computedAuthHash = computeExternalReportAuthorityHash(evidence.externalAuthority);
      if (
        computedAuthHash.length !== evidence.externalAuthorityHash.length ||
        !timingSafeEqual(Buffer.from(computedAuthHash, 'utf8'), Buffer.from(evidence.externalAuthorityHash, 'utf8'))
      ) {
        return {
          valid: false,
          layer: 'grounding',
          error: 'External report authority hash mismatch in reportEvidence',
        };
      }
    }
    if (options.reportEvidenceStore) {
      const art = options.reportEvidenceStore.getArtifact(evidence.artifactId);
      if (!art) {
        return {
          valid: false,
          layer: 'grounding',
          error: `Observation artifact '${evidence.artifactId}' not found in reportEvidenceStore`,
        };
      }
      if (art.kind !== evidence.kind) {
        return {
          valid: false,
          layer: 'grounding',
          error: `Observation artifact kind mismatch: expected '${evidence.kind}', found '${art.kind}'`,
        };
      }
      if (requiresExternalAuth && (art.externalAuthorityHash || evidence.externalAuthorityHash)) {
        const artAuthHash = art.externalAuthorityHash ?? '';
        const evAuthHash = evidence.externalAuthorityHash ?? '';
        if (
          !artAuthHash ||
          !evAuthHash ||
          artAuthHash.length !== evAuthHash.length ||
          !timingSafeEqual(Buffer.from(artAuthHash, 'utf8'), Buffer.from(evAuthHash, 'utf8'))
        ) {
          return {
            valid: false,
            layer: 'grounding',
            error: 'External report authority hash mismatch against observation artifact',
          };
        }
      }
    }
  }

  return {
    valid: true,
    parsed: parsed as PlannerResponse,
  };
}
