import { expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { PERSONAL_OPT_IN_SERVICES, SERVICE_REGISTRY } from '@wap/tool-schemas';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directories = ['packages/planner/src', 'packages/executor/src', 'apps/chat-api/src/routes', 'apps/chat-api/src/services', 'apps/chat-web/src'];
const exceptions = [
  { file: 'apps/chat-api/src/services/slack/slack-private-read-wrapper.ts', pattern: /^slack\.com$/, reason: 'SLACK-03B4A provider boundary pins the native Slack credential destination; no generic routing branch.' },
  { file: 'apps/chat-api/src/services/slack/slack-proposal-service.ts', pattern: /^(?:calendar|github)$/, reason: 'SLACK-06 proposal service maps personal cross-service targets into proposal workflow plan input.' },
  { file: 'apps/chat-web/src/components/slack/SlackAutomationSettings.tsx', pattern: /^(?:trello|jira|github)$/, reason: 'SLACK-06 automation settings UI configures cross-service proposal destination targets.' },
  { file: 'apps/chat-web/src/components/slack/SlackProposalCard.tsx', pattern: /^(?:trello|jira|github)$/, reason: 'SLACK-06 proposal inbox card lets the owner review or override cross-service destination targets.' },
  { file: 'packages/planner/src/validator.ts', pattern: /^(?:trello\.(?:create_card|add_member)|sheets\.create_sheet)$/, reason: 'Trello board membership and Sheets tab creation business rules; explicit W3-00 exception.' },
  { file: 'packages/planner/src/planner.ts', pattern: /^(?:github\.(?:list_pull_requests|list_issues)|jira\.search_issues|sheets\.read_range)$/, reason: 'FLOW-01 & FLOW-05 deterministic report evidence binding maps verified read observations into report renderers.' },
  { file: 'packages/planner/src/prompts/system-prompt.ts', pattern: /^(?:trello\.(?:create_card|add_member)|slack\.send_message|telegram(?:\.[A-Za-z_][\w]*)?|notion(?:\.[A-Za-z_][\w]*)?|github(?:\.[A-Za-z_][\w]*)?|sheets(?:\.[A-Za-z_][\w]*)?)$/, reason: 'Catalog-gated example and service guidance; keep prompt and golden comparability.' },
  { file: 'packages/planner/src/recipients.ts', pattern: /^(?:sheets|notion|trello|jira|calendar)$/, reason: 'Service recipient label and structured calendar attendee extraction rules.' },
  { file: 'apps/chat-web/src/components/MissionControlLaunchpad.tsx', pattern: /^(trello\.(create_card|add_member|add_checklist|search_boards|search_cards)|slack\.(send_message|search_channels)|github\.search_issues)$/, reason: 'Existing sample workflows, registered-tool availability checked by FE-01; frontend naming follows W3-00b.' },
  { file: 'apps/chat-web/src/components/LandingPage.tsx', pattern: /^(trello|slack|github)$/, reason: 'Introduction display strings, permitted by task.' },
  { file: 'apps/chat-web/src/components/LoginPage.tsx', pattern: /^(trello|slack|github)$/, reason: 'Login display strings, permitted by task.' },
  { file: 'apps/chat-web/src/components/Cockpit.tsx', pattern: /^sheets\.create_sheet$/, reason: 'Cockpit destination label formatting for Sheets tab creation.' },
  { file: 'apps/chat-web/src/pages/Guide/data.tsx', pattern: /^(?:trello|slack|github|sheets|calendar|notion|telegram|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'FE-10 presentation content; every declared tool is checked against the live catalog.' },
  { file: 'apps/chat-web/src/pages/Guide/gmail-data.tsx', pattern: /^(?:sheets)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Guide presentation content for Gmail and Sheets workflows.' },
  { file: 'apps/chat-web/src/pages/Guide/mysheets-data.tsx', pattern: /^(?:trello|slack|github|sheets|calendar|notion|telegram|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'OAUTH-03 presentation content; sample prompts for personal sheets workflows.' },
  { file: 'apps/chat-web/src/pages/Guide/GuidePage.tsx', pattern: /^(?:telegram|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Guide 1-click OAuth showcase cards.' },
  { file: 'apps/chat-api/src/routes/connections/trello.ts', pattern: /^trello(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Trello OAuth names that service.' },
  { file: 'apps/chat-api/src/routes/connections/mysheets.ts', pattern: /^sheets(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Google Sheets OAuth names that service.' },
  { file: 'apps/chat-api/src/routes/connections/github.ts', pattern: /^github(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal GitHub OAuth names that service.' },
  { file: 'apps/chat-api/src/routes/connections/telegram.ts', pattern: /^telegram(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Telegram 1-click pairing names that service.' },
  { file: 'apps/chat-api/src/routes/connections/notion.ts', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion OAuth names that service.' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', pattern: /^(?:trello|github|telegram|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth services are managed outside shared service config.' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', pattern: /^(?:telegram|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth adapter construction names those services.' },
  { file: 'apps/chat-api/src/services/chat-service.ts', pattern: /^(?:trello|sheets|calendar|github|telegram|notion|jira|slack)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth and digest candidate evaluation names those services.' },
  { file: 'apps/chat-web/src/services/job-readiness.ts', pattern: /^(?:trello|slack|github|sheets|calendar|jira|notion|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'FLOW-04 Core production jobs readiness definition names those services.' },
  { file: 'apps/chat-api/src/services/schedules/sheets-digest-candidate.ts', pattern: /^(?:sheets|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Sheets digest candidate checks sheets read source and slack/telegram destination.' },
  { file: 'apps/chat-api/src/services/schedules/org-sheets-digest-source.ts', pattern: /^sheets(?:\.(?:read_range|list_spreadsheets|list_sheets))?$/, reason: 'Organization Sheets digest source boundary resolves and verifies the exact approved workbook, tab, and range.' },
  { file: 'apps/chat-api/src/services/schedules/sheets-digest-runner.ts', pattern: /^(?:sheets|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Sheets digest runner reads sheets and delivers to slack/telegram.' },
  { file: 'apps/chat-api/src/services/schedules/calendar-digest-candidate.ts', pattern: /^(?:calendar|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Calendar digest candidate checks calendar read source and slack/telegram destination.' },
  { file: 'apps/chat-api/src/services/schedules/calendar-digest-runner.ts', pattern: /^(?:calendar|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Calendar digest runner reads calendar and delivers to slack/telegram.' },
  { file: 'apps/chat-api/src/services/schedules/github-digest-candidate.ts', pattern: /^(?:github|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled GitHub-to-Slack digest candidate validation.' },
  { file: 'apps/chat-api/src/services/schedules/github-digest-runner.ts', pattern: /^(?:github|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled GitHub-to-Slack digest execution.' },
  { file: 'apps/chat-api/src/services/schedules/trello-digest-candidate.ts', pattern: /^(?:trello|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled Trello digest candidate validation.' },
  { file: 'apps/chat-api/src/services/schedules/trello-digest-runner.ts', pattern: /^(?:trello|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled Trello digest execution.' },
  { file: 'apps/chat-api/src/services/schedules/notion-digest-candidate.ts', pattern: /^(?:notion|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled Notion digest candidate validation.' },
  { file: 'apps/chat-api/src/services/schedules/notion-digest-runner.ts', pattern: /^(?:notion|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled Notion digest execution.' },
  { file: 'apps/chat-api/src/services/schedules/jira-digest-candidate.ts', pattern: /^(?:jira|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled read-only Jira digest candidate validation.' },
  { file: 'apps/chat-api/src/services/schedules/jira-digest-runner.ts', pattern: /^(?:jira|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled read-only Jira digest execution.' },
  { file: 'apps/chat-api/src/services/schedules/telegram-digest-candidate.ts', pattern: /^(?:trello|slack|github|sheets|calendar|notion|telegram|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Telegram digest candidate checks read-only sources and telegram destination.' },
  { file: 'apps/chat-api/src/services/schedules/telegram-digest-runner.ts', pattern: /^(?:telegram|notion)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Telegram digest runner delivers reports to telegram.' },
  { file: 'apps/chat-api/src/services/schedules/multi-source-digest-candidate.ts', pattern: /^(?:trello|slack|github|sheets|calendar|notion|telegram|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Shared multi-source digest candidate maps allowed read-only tools and rejects write intents.' },
  { file: 'apps/chat-api/src/services/schedules/multi-source-digest-reader.ts', pattern: /^(?:trello|slack|github|sheets|calendar|notion|telegram|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Shared multi-source digest reader executes read-only tools across selected services.' },
  { file: 'apps/chat-api/src/services/schedules/slack-digest-candidate.ts', pattern: /^(?:slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled multi-source Slack digest candidate validates read sources and resolves target Slack channel.' },
  { file: 'apps/chat-api/src/services/schedules/slack-digest-runner.ts', pattern: /^(?:trello|slack|telegram)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Scheduled multi-source Slack digest runner verifies workspace Slack credential, resolves mentions, and posts Block Kit digests.' },
  { file: 'apps/chat-api/src/services/slack/slack-mention-resolver.ts', pattern: /^slack\.search_users$/, reason: 'Best-effort workspace member directory lookup via slack.search_users for safe assignee mentions.' },
  { file: 'apps/chat-api/src/services/schedules/legacy-digest-policy.ts', pattern: /^(?:github|trello|sheets|calendar|slack|telegram|notion|jira|gmail)$/, reason: 'Legacy digest kind classification and lookup loader extracted out of schedule-service.ts.' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', pattern: /^(?:sheets|calendar|slack|telegram|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Digest schedule confirmation checks service kind.' },
  { file: 'apps/chat-api/src/services/schedules/run-state.ts', pattern: /^slack$/, reason: 'Identifies the immutable destination of a previously dispatched Slack digest.' },
  { file: 'apps/chat-api/src/services/schedules/schedule-runner.ts', pattern: /^slack$/, reason: 'Identifies a Slack dispatch snapshot for startup recovery after the schedule kind changed.' },
  { file: 'apps/chat-api/src/services/schedules/digest-scope-guard.ts', pattern: /^(?:github|slack|telegram|trello|jira)$/, reason: 'PR-R1-C1 + myjira_digest + slack_digest live digest scope guard maps digest kinds to pinned credentials and verifies jira_grant_sites product type in SQL.' },
  { file: 'apps/chat-api/src/services/registered-services.ts', pattern: /^(?:telegram|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth registration names those services.' },
  { file: 'apps/chat-api/src/services/jira/jira-oauth-client.ts', pattern: /^jira$/, reason: 'Jira-specific OAuth client filters accessible Jira resources returned by Atlassian.' },
  { file: 'apps/chat-api/src/services/jira/jira-lease-manager.ts', pattern: /^jira$/, reason: 'Jira-specific authorization lease checks grant-site product type in SQL.' },
  { file: 'apps/chat-api/src/services/jira/jira-policy-service.ts', pattern: /^jira$/, reason: 'Jira-specific source revalidation checks grant-site product type in SQL.' },
  { file: 'apps/chat-api/src/services/jira/jira-plan-binding.ts', pattern: /^jira$/, reason: 'Jira-specific plan binding checks grant-site product type in SQL.' },
  { file: 'apps/chat-api/src/services/jira/jira-approval-guard.ts', pattern: /^jira$/, reason: 'Jira-specific approval binding checks grant-site product type in SQL.' },
  { file: 'apps/chat-api/src/services/jira/jira-dispatch-guard.ts', pattern: /^jira$/, reason: 'Jira-specific dispatch guard checks grant-site product type in SQL.' },
  { file: 'apps/chat-api/src/services/jira/jira-history-sanitizer.ts', pattern: /^jira$/, reason: 'Jira-specific history sanitizer checks message service type.' },
  { file: 'apps/chat-api/src/services/jira-legacy-migration.ts', pattern: /^jira$/, reason: 'JIRA-11 legacy Jira schedule migration scans and pauses legacy jira.* schedules.' },
  { file: 'apps/chat-api/src/services/trello/connection-reference.ts', pattern: /^trello(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Trello OAuth names that service.' },
  { file: 'apps/chat-api/src/services/trello/token-manager.ts', pattern: /^trello(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Trello OAuth names that service.' },
  { file: 'apps/chat-api/src/services/github/connection-reference.ts', pattern: /^github(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal GitHub OAuth names that service.' },
  { file: 'apps/chat-api/src/services/github/token-manager.ts', pattern: /^github(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal GitHub OAuth names that service.' },
  { file: 'apps/chat-api/src/services/telegram/connection-reference.ts', pattern: /^telegram(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Telegram connection lookup names that service.' },
  { file: 'apps/chat-api/src/services/telegram/allowed-chats.ts', pattern: /^telegram$/, reason: 'Telegram update retention loads active personal Telegram chat allowlists from service_credentials.' },
  { file: 'apps/chat-api/src/services/notion/connection-reference.ts', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion OAuth names that service.' },
  { file: 'apps/chat-api/src/services/notion/digest-source-authority.ts', pattern: /^notion\.query_database$/, reason: 'Notion digest source authority re-reads the pinned database before sending.' },
  { file: 'apps/chat-api/src/services/notion/token-manager.ts', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion OAuth names that service.' },
  { file: 'apps/chat-web/src/pages/Cockpit/PlanMoment.tsx', pattern: /^(?:calendar|notion|trello)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Cockpit plan step preview pills for personal OAuth services.' },
  { file: 'apps/chat-web/src/pages/Cockpit/PreviewContents.tsx', pattern: /^(?:trello|notion|sheets|calendar|github)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Cockpit step preview cards for domain tools.' },
  { file: 'apps/chat-web/src/pages/Cockpit/ReceiptMoment.tsx', pattern: /^(?:trello|github|telegram|notion|sheets|jira|calendar)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth receipt displays account and execution metrics.' },
  { file: 'apps/chat-web/src/pages/Cockpit/RecoveryMoment.tsx', pattern: /^(?:sheets|notion|trello)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Cockpit recovery helper links for write steps.' },
  { file: 'apps/chat-web/src/pages/Cockpit/RequestMoments.tsx', pattern: /^(?:calendar|sheets|jira|github|slack|trello)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Cockpit request status chips and FLOW-04 default resource selector.' },
  { file: 'apps/chat-web/src/pages/Cockpit/ScheduleMoment.tsx', pattern: /^(?:sheets|calendar|github|slack|telegram|trello|notion|jira)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Digest schedule confirmation displays destination service.' },
  { file: 'apps/chat-web/src/pages/History/ScheduleSection.tsx', pattern: /^slack$/, reason: 'Schedule history row displays Slack destination label for slack_digest.' },
  { file: 'apps/chat-web/src/pages/Responses/ResponseMoment.tsx', pattern: /^(?:trello|github|telegram|notion)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal OAuth refusal displays connect button.' },
  { file: 'apps/chat-web/src/pages/Settings/TrelloConnection.tsx', pattern: /^trello(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Trello OAuth names that service.' },
  { file: 'apps/chat-web/src/pages/Settings/GitHubConnection.tsx', pattern: /^github(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal GitHub OAuth names that service.' },
  { file: 'apps/chat-web/src/pages/Settings/TelegramConnection.tsx', pattern: /^telegram(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Telegram connection settings UI names that service.' },
  { file: 'apps/chat-web/src/pages/Settings/NotionConnection.tsx', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion OAuth names that service.' },
  { file: 'apps/chat-web/src/pages/Settings/SettingsPage.tsx', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion OAuth connection card in settings.' },
  { file: 'apps/chat-web/src/pages/Settings/useSettings.ts', pattern: /^(?:trello|github|telegram|notion|calendar|sheets)(?:\.[A-Za-z_][\w]*)?$/, reason: 'Settings excludes personal OAuth services from shared credential list.' },
  { file: 'apps/chat-web/src/views/TelegramCallbackView.tsx', pattern: /^telegram(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Telegram callback view names that service.' },
  { file: 'apps/chat-web/src/views/NotionCallbackView.tsx', pattern: /^notion(?:\.[A-Za-z_][\w]*)?$/, reason: 'Personal Notion callback view names that service.' },
];

function collectServiceLiterals(
  source: string,
  ids: readonly string[],
): Array<{ value: string; id: string; fn: string }> {
  const found: Array<{ value: string; id: string; fn: string }> = [];
  const names = ids.join('|');
  const exact = new RegExp(`^((${names})(?:\\.[A-Za-z_][\\w]*)?)$`);
  const embedded = new RegExp(`["\\x27\\x60]((${names})(?:\\.[A-Za-z_][\\w]*)?)["\\x27\\x60]`, 'g');
  const tree = ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  function enclosingFunctionName(node: ts.Node): string {
    let cur: ts.Node | undefined = node.parent;
    while (cur) {
      if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
      if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
      if (
        ts.isVariableDeclaration(cur) &&
        ts.isIdentifier(cur.name) &&
        cur.initializer &&
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
      ) {
        return cur.name.text;
      }
      if (
        ts.isPropertyAssignment(cur) &&
        ts.isIdentifier(cur.name) &&
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
      ) {
        return cur.name.text;
      }
      cur = cur.parent;
    }
    return '<module>';
  }

  function visit(node: ts.Node) {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const m = exact.exec(node.text);
      if (m) {
        found.push({ value: m[1]!, id: m[2]!, fn: enclosingFunctionName(node) });
      } else {
        for (const match of node.text.matchAll(embedded)) {
          if (match[1] && match[2]) {
            found.push({ value: match[1], id: match[2], fn: enclosingFunctionName(node) });
          }
        }
      }
    }
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      ts.isIdentifier(node.name) &&
      ids.includes(node.name.text)
    ) {
      found.push({
        value: node.name.text,
        id: node.name.text,
        fn: enclosingFunctionName(node),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}

function literals(source: string, ids: readonly string[]): string[] {
  return collectServiceLiterals(source, ids).map((hit) => hit.value);
}
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'transports' || entry.name === '__tests__' ? [] : files(path);
    return /\.(?:ts|tsx)$/.test(path) && !/\.(?:test|spec)\./.test(path) ? [path] : [];
  });
}

it('catches standalone ids, tool literals, object keys and embedded plan examples, excluding comments', () => {
  expect(literals("const a = 'demo'; const b = 'demo.list_things'; const c = { demo: 1 }; const d = " + '\x60{"tool":"demo.create_thing"}\x60' + "; // 'demo'", ['demo']))
    .toEqual(['demo', 'demo.list_things', 'demo', 'demo.create_thing']);
});
it('contains no service-specific core branches beyond exact documented exceptions', () => {
  const ids = SERVICE_REGISTRY.map(service => service.id);
  const violations = directories.flatMap(directory => files(join(root, directory))).flatMap(path => {
    const file = relative(root, path).replaceAll('\\', '/');
    return literals(readFileSync(path, 'utf8'), ids)
      .filter(value => !exceptions.some(exception => exception.file === file && exception.pattern.test(value)))
      .map(value => file + ': ' + value);
  });
  expect(violations).toEqual([]);
});
it('keeps native pilot literal counts at zero in core files', () => {
  const count = (file: string, id: string) => literals(readFileSync(join(root, file), 'utf8'), [id]).length;
  expect(count('apps/chat-api/src/services/registered-services.ts', 'github')).toBe(0);
  expect(count('apps/chat-api/src/services/registered-services.ts', 'trello')).toBe(0);
  expect(count('apps/chat-api/src/services/adapter-factory.ts', 'github')).toBe(0);
  expect(count('apps/chat-api/src/services/adapter-factory.ts', 'trello')).toBe(0);
  const scheduleServiceSource = readFileSync(
    join(root, 'apps/chat-api/src/services/schedules/schedule-service.ts'),
    'utf8',
  );
  expect(count('apps/chat-api/src/services/schedules/schedule-service.ts', 'github')).toBe(0);
  expect(count('apps/chat-api/src/services/schedules/schedule-service.ts', 'trello')).toBe(0);
  expect(scheduleServiceSource).not.toMatch(/\bisLegacyGithubDigestService\b/);
  expect(scheduleServiceSource).not.toMatch(/\bisLegacyTrelloDigestService\b/);
});

interface OrchestrationLiteralBudget {
  readonly file: string;
  readonly id: string;
  readonly fn: string;
  readonly count: number;
  readonly purpose: string;
}

const OPT_IN_AND_MYSLACK_IDS = [
  ...PERSONAL_OPT_IN_SERVICES.map((service) => service.id),
  'myslack',
] as const;

const REMAINING_SHARED_CORE_IDS = [
  'notion',
  'telegram',
  'sheets',
  'calendar',
  'jira',
  'slack',
] as const;

const ORCHESTRATION_OPT_IN_FILES = [
  'apps/chat-api/src/services/registered-services.ts',
  'apps/chat-api/src/services/adapter-factory.ts',
  'apps/chat-api/src/services/schedules/schedule-service.ts',
  'apps/chat-api/src/services/execution-service.ts',
  'apps/chat-api/src/services/chat-service.ts',
  'apps/chat-api/src/config/gmail-tools-runtime.ts',
  'apps/chat-api/src/routes/services-routes.ts',
  'apps/chat-api/src/services/plugins/legacy-service-bridge.ts',
  'apps/chat-api/src/services/plugins/gather-dispatch.ts',
  'apps/chat-api/src/services/plugins/plan-binding.ts',
  'apps/chat-api/src/services/plugins/tool-ownership.ts',
  'apps/chat-api/src/services/plugins/registry.ts',
  'apps/chat-api/src/services/plugins/register.ts',
  'apps/chat-api/src/server.ts',
  'packages/planner/src/router.ts',
  'packages/planner/src/planner.ts',
] as const;

const ORCHESTRATION_SHARED_CORE_FILES = [
  'apps/chat-api/src/services/registered-services.ts',
  'apps/chat-api/src/services/adapter-factory.ts',
  'apps/chat-api/src/services/schedules/schedule-service.ts',
] as const;

/**
 * Exact base (dd2b4512) per-(file, id, function) orchestration literal ledger for
 * PERSONAL_OPT_IN_SERVICES + myslack, plus remaining unmigrated SERVICE_REGISTRY IDs
 * in core dispatchers. Ratchet counts down in each 6B PR; never add new branches.
 */
const PHASE6_OPT_IN_ORCHESTRATION_BUDGET: readonly OrchestrationLiteralBudget[] = [
  // apps/chat-api/src/services/registered-services.ts
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'gmail', fn: 'resolveGmailCatalogEntry', count: 3, purpose: 'Legacy Gmail personal catalog resolver (6B.07)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'mycalendar', fn: 'resolveMyCalendarCatalogEntry', count: 3, purpose: 'Legacy MyCalendar personal catalog resolver (6B.06)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'myjira', fn: 'resolveMyJiraCatalogEntry', count: 1, purpose: 'Legacy MyJira workspace catalog resolver (6B.09)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'mysheets', fn: '<module>', count: 6, purpose: 'MySheets Drive/Docs read & write kill-switch sets (6B.04)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'mysheets', fn: 'resolveMySheetsCatalogEntry', count: 3, purpose: 'Legacy MySheets personal catalog resolver (6B.04)' },
  // apps/chat-api/src/services/adapter-factory.ts
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'gmail', fn: 'clearPersonal', count: 1, purpose: 'Clear Gmail token cache (6B.07)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'gmail', fn: 'getAdapterForService', count: 1, purpose: 'Dispatch Gmail legacy adapter (6B.07)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'gmail', fn: 'gmailAdapter', count: 1, purpose: 'Load personal Gmail credential (6B.07)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mycalendar', fn: 'clearPersonal', count: 1, purpose: 'Clear MyCalendar token cache (6B.06)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mycalendar', fn: 'getAdapterForService', count: 1, purpose: 'Dispatch MyCalendar legacy adapter (6B.06)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mycalendar', fn: 'mycalendarAdapter', count: 1, purpose: 'Load personal MyCalendar credential (6B.06)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'myjira', fn: 'clearPersonal', count: 1, purpose: 'Clear MyJira token cache (6B.09)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'myjira', fn: 'execute', count: 2, purpose: 'MyJira write/read permission mapping in legacy adapter (6B.09)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'myjira', fn: 'getAdapterForService', count: 1, purpose: 'Dispatch MyJira legacy adapter (6B.09)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mysheets', fn: 'clearPersonal', count: 1, purpose: 'Clear MySheets token cache (6B.04)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mysheets', fn: 'getAdapterForService', count: 1, purpose: 'Dispatch MySheets legacy adapter (6B.04)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'mysheets', fn: 'mysheetsAdapter', count: 1, purpose: 'Load personal MySheets credential (6B.04)' },
  // apps/chat-api/src/services/schedules/schedule-service.ts
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'assertSlackDigestCanResumeInTx', count: 1, purpose: 'Verify pinned Gmail source in legacy slack_digest resume' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'assertTelegramDigestCanResumeInTx', count: 1, purpose: 'Verify pinned Gmail source in legacy telegram_digest resume' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'buildConfirmedDelivery', count: 2, purpose: 'Build legacy multi-source Gmail digest binding' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'confirmProposal', count: 2, purpose: 'Confirm legacy digest proposal with Gmail source' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'createReauthorizePreview', count: 5, purpose: 'Reauthorize legacy digest with Gmail source' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'gmail', fn: 'verifyTelegramDigestGmailConfigInTx', count: 1, purpose: 'Verify Gmail config in legacy telegram_digest TX' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'mycalendar', fn: 'assertCalendarDigestCanResumeInTx', count: 2, purpose: 'Verify MyCalendar resume authority in legacy calendar_digest' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'mycalendar', fn: 'confirmProposal', count: 2, purpose: 'Confirm legacy calendar_digest proposal' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'mycalendar', fn: 'createReauthorizePreview', count: 3, purpose: 'Reauthorize legacy calendar_digest preview' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'myjira', fn: 'assertTelegramDigestCanResumeInTx', count: 1, purpose: 'Verify MyJira source in legacy telegram_digest resume' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'myjira', fn: 'confirmProposal', count: 3, purpose: 'Confirm legacy myjira_digest proposal' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'mysheets', fn: 'confirmProposal', count: 2, purpose: 'Confirm legacy sheets_digest proposal' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'mysheets', fn: 'createReauthorizePreview', count: 5, purpose: 'Reauthorize legacy sheets_digest preview' },
  // apps/chat-api/src/services/execution-service.ts
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myjira', fn: 'approveAndStart', count: 4, purpose: 'MyJira G2A permission mapping before approval CAS' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myjira', fn: 'onStepUpdate', count: 1, purpose: 'MyJira step stream guard' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myjira', fn: 'restoreController', count: 4, purpose: 'MyJira G2A permission mapping during recovery' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myslack', fn: 'getAdapter', count: 1, purpose: 'MySlack personal read/write adapter dispatch' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myslack', fn: 'getLatestExecutionSnapshot', count: 1, purpose: 'MySlack snapshot reconciliation flag' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myslack', fn: 'reconcileSlackPost', count: 1, purpose: 'MySlack post unknown-outcome reconciliation' },
  { file: 'apps/chat-api/src/services/execution-service.ts', id: 'myslack', fn: 'requiresSlackPostReconcile', count: 2, purpose: 'Detect MySlack write step requiring reconcile' },
  // apps/chat-api/src/services/chat-service.ts
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'gmail', fn: '<module>', count: 1, purpose: 'Legacy Gmail plan connection label' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'gmail', fn: 'bindConnections', count: 11, purpose: 'Bind personal Gmail connection onto plan preview' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'gmail', fn: 'evaluateLegacyCandidate', count: 4, purpose: 'Legacy Gmail digest candidate evaluation' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'gmail', fn: 'loadActiveConnections', count: 1, purpose: 'Load active personal Gmail status for chat' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mycalendar', fn: '<module>', count: 1, purpose: 'Legacy MyCalendar plan connection label' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mycalendar', fn: 'bindConnections', count: 12, purpose: 'Bind personal MyCalendar connection onto plan preview' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mycalendar', fn: 'evaluateLegacyCandidate', count: 4, purpose: 'Legacy MyCalendar digest candidate evaluation' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mycalendar', fn: 'loadActiveConnections', count: 1, purpose: 'Load active personal MyCalendar status for chat' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'myjira', fn: 'bindConnections', count: 5, purpose: 'Bind MyJira workspace authority onto plan preview' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'myjira', fn: 'evaluateLegacyCandidate', count: 3, purpose: 'Legacy MyJira digest candidate evaluation' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'myjira', fn: 'prepareProposal', count: 3, purpose: 'MyJira proposal context validation' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'myjira', fn: 'prepareResponse', count: 3, purpose: 'MyJira response egress/context check' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: '<module>', count: 1, purpose: 'Legacy MySheets plan connection label' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'bindConnections', count: 10, purpose: 'Bind personal MySheets connection onto plan preview' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'evaluateLegacyCandidate', count: 5, purpose: 'Legacy MySheets digest candidate evaluation' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'execute', count: 2, purpose: 'MySheets quick-create/readback step helper' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'loadActiveConnections', count: 1, purpose: 'Load active personal MySheets status for chat' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'resolveTargetSpreadsheet', count: 1, purpose: 'Resolve pinned MySheets target workbook' },
  { file: 'apps/chat-api/src/services/chat-service.ts', id: 'mysheets', fn: 'resolveTargetSpreadsheetAsync', count: 1, purpose: 'Resolve pinned MySheets target workbook async' },
  // apps/chat-api/src/config/gmail-tools-runtime.ts
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'gmail', fn: 'createToolRuntimeFactory', count: 1, purpose: 'Route sandbox gmail adapter to personal factory' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'gmail', fn: 'mayFallbackToShared', count: 3, purpose: 'Prevent Gmail fallback to canned shared writes' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'gmail', fn: 'runtimeGmailAdapter', count: 1, purpose: 'Sandbox Gmail adapter lookup' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'gmail', fn: 'runtimePlannerSearchMode', count: 1, purpose: 'Select LLM search mode for gmail sandbox fixture' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'gmail', fn: 'runtimeToolCatalogWithMetadata', count: 1, purpose: 'Keep Gmail personal tools in sandbox catalog' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mycalendar', fn: 'createToolRuntimeFactory', count: 1, purpose: 'Route sandbox mycalendar adapter to personal factory' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mycalendar', fn: 'mayFallbackToShared', count: 3, purpose: 'Prevent MyCalendar fallback to canned shared writes' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mycalendar', fn: 'runtimePlannerSearchMode', count: 1, purpose: 'Select LLM search mode for mycalendar sandbox fixture' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mycalendar', fn: 'runtimeToolCatalogWithMetadata', count: 2, purpose: 'Personal MyCalendar vs shared Calendar boundary' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'myjira', fn: 'createToolRuntimeFactory', count: 1, purpose: 'Route sandbox myjira adapter to personal factory' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'myjira', fn: 'mayFallbackToShared', count: 3, purpose: 'Prevent MyJira fallback to canned shared writes' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'myjira', fn: 'runtimeToolCatalogWithMetadata', count: 1, purpose: 'Keep MyJira tools in sandbox catalog' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mysheets', fn: 'createToolRuntimeFactory', count: 1, purpose: 'Route sandbox mysheets adapter to personal factory' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mysheets', fn: 'mayFallbackToShared', count: 3, purpose: 'Prevent MySheets fallback to canned shared writes' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mysheets', fn: 'runtimePlannerSearchMode', count: 1, purpose: 'Select LLM search mode for mysheets sandbox fixture' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'mysheets', fn: 'runtimeToolCatalogWithMetadata', count: 2, purpose: 'Personal MySheets vs shared Sheets boundary' },
  { file: 'apps/chat-api/src/config/gmail-tools-runtime.ts', id: 'myslack', fn: 'createToolRuntimeFactory', count: 1, purpose: 'Route sandbox myslack adapter to personal factory' },
  // apps/chat-api/src/routes/services-routes.ts
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'gmail', fn: '<module>', count: 1, purpose: 'Exclude personal Gmail from shared service config' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'gmail', fn: 'googleConnection', count: 1, purpose: 'Load personal Gmail connection status' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'gmail', fn: 'personalGmail', count: 1, purpose: 'Serialize Gmail card in /api/services' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mycalendar', fn: '<module>', count: 1, purpose: 'Exclude personal MyCalendar from shared service config' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mycalendar', fn: 'googleConnection', count: 1, purpose: 'Load personal MyCalendar connection status' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mycalendar', fn: 'personalMyCalendar', count: 1, purpose: 'Serialize MyCalendar card in /api/services' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mysheets', fn: '<module>', count: 1, purpose: 'Exclude personal MySheets from shared service config' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mysheets', fn: 'googleConnection', count: 1, purpose: 'Load personal MySheets connection status' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'mysheets', fn: 'personalMySheets', count: 1, purpose: 'Serialize MySheets card in /api/services' },
  { file: 'apps/chat-api/src/routes/services-routes.ts', id: 'myslack', fn: 'createServicesRoutes', count: 1, purpose: 'Expose personal MySlack status in /api/services' },
  // apps/chat-api/src/services/plugins/legacy-service-bridge.ts
  { file: 'apps/chat-api/src/services/plugins/legacy-service-bridge.ts', id: 'myslack', fn: '<module>', count: 1, purpose: 'MYSLACK_PLUGIN_ID constant removed in 6B.11' },
  { file: 'apps/chat-api/src/services/plugins/legacy-service-bridge.ts', id: 'myslack', fn: 'createBoundMySlackAdapter', count: 1, purpose: 'Bound MySlack write adapter helper (6B.11)' },
  // apps/chat-api/src/server.ts
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'bootstrap', count: 4, purpose: 'Bootstrap personal Gmail OAuth wiring and routes (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'createSheetsDigestAdapter', count: 2, purpose: 'Sheets digest adapter fallback checks personal Gmail runtime (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'legacyGatherSearch', count: 1, purpose: 'Legacy Gather search dispatch for Gmail (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'onConnectionChanged', count: 1, purpose: 'Invalidate personal Gmail token cache on connection change (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'onReconnectRequired', count: 1, purpose: 'Invalidate personal Gmail cache on reconnect required (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'gmail', fn: 'plannerFor', count: 1, purpose: 'Configure planner search mode for personal Gmail (6B.07)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mycalendar', fn: 'bootstrap', count: 3, purpose: 'Bootstrap personal MyCalendar OAuth wiring and routes (6B.06)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mycalendar', fn: 'onConnectionChanged', count: 1, purpose: 'Invalidate personal MyCalendar cache on connection change (6B.06)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mycalendar', fn: 'onReconnectRequired', count: 1, purpose: 'Invalidate personal MyCalendar cache on reconnect required (6B.06)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mycalendar', fn: 'plannerFor', count: 1, purpose: 'Configure planner search mode for personal MyCalendar (6B.06)' },
  { file: 'apps/chat-api/src/server.ts', id: 'myjira', fn: 'legacyGatherSearch', count: 1, purpose: 'Legacy Gather search dispatch for MyJira (6B.09)' },
  { file: 'apps/chat-api/src/server.ts', id: 'myjira', fn: 'onConnectionChanged', count: 1, purpose: 'Invalidate MyJira cache on connection change (6B.09)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mysheets', fn: 'bootstrap', count: 4, purpose: 'Bootstrap personal MySheets OAuth wiring and routes (6B.04)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mysheets', fn: 'createSheetsDigestAdapter', count: 2, purpose: 'Sheets digest adapter fallback checks personal MySheets runtime (6B.04)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mysheets', fn: 'onConnectionChanged', count: 1, purpose: 'Invalidate personal MySheets cache on connection change (6B.04)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mysheets', fn: 'onReconnectRequired', count: 1, purpose: 'Invalidate personal MySheets cache on reconnect required (6B.04)' },
  { file: 'apps/chat-api/src/server.ts', id: 'mysheets', fn: 'plannerFor', count: 1, purpose: 'Configure planner search mode for personal MySheets (6B.04)' },
  { file: 'apps/chat-api/src/server.ts', id: 'myslack', fn: 'bootstrap', count: 1, purpose: 'Bootstrap personal MySlack runtime wiring (6B.11)' },
  // packages/planner/src/router.ts
  { file: 'packages/planner/src/router.ts', id: 'myjira', fn: 'routeIntentDetailed', count: 2, purpose: 'Route Jira intent to MyJira in organization workspace' },
  // packages/planner/src/planner.ts
  { file: 'packages/planner/src/planner.ts', id: 'gmail', fn: 'lookup', count: 1, purpose: 'Planner Gather lookup for personal Gmail (6B.07)' },
  { file: 'packages/planner/src/planner.ts', id: 'myjira', fn: 'bindReportEvidenceIfApplicable', count: 1, purpose: 'Planner report evidence binding for MyJira (6B.09)' },
  { file: 'packages/planner/src/planner.ts', id: 'myjira', fn: 'lookup', count: 1, purpose: 'Planner Gather lookup for MyJira (6B.09)' },
  { file: 'packages/planner/src/planner.ts', id: 'myjira', fn: 'withJiraOpenFilter', count: 1, purpose: 'Planner open-issue JQL filter helper for MyJira (6B.09)' },
];

const PHASE6_SHARED_CORE_ORCHESTRATION_BUDGET: readonly OrchestrationLiteralBudget[] = [
  // apps/chat-api/src/services/registered-services.ts
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'notion', fn: 'resolveNotionPersonalCatalogEntry', count: 1, purpose: 'Legacy Notion personal catalog entry (6B.01)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'notion', fn: 'resolveToolCatalogFor', count: 1, purpose: 'Replace shared Notion tools with personal OAuth tools (6B.01)' },
  { file: 'apps/chat-api/src/services/registered-services.ts', id: 'telegram', fn: 'resolveTelegramCatalogEntry', count: 3, purpose: 'Legacy Telegram catalog entry (6B.02)' },
  // apps/chat-api/src/services/adapter-factory.ts
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'jira', fn: 'getAdapterForService', count: 1, purpose: 'G2A shared Jira block (6B.08)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'notion', fn: 'getAdapterForService', count: 1, purpose: 'Personal Notion OAuth dispatch (6B.01)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'telegram', fn: 'getAdapterForService', count: 1, purpose: 'Personal Telegram dispatch (6B.02)' },
  { file: 'apps/chat-api/src/services/adapter-factory.ts', id: 'telegram', fn: 'telegramAdapter', count: 1, purpose: 'Load personal Telegram credential (6B.02)' },
  // apps/chat-api/src/services/schedules/schedule-service.ts
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'jira', fn: 'assertJiraDigestConfigInTx', count: 1, purpose: 'Verify pinned Jira source in legacy myjira_digest TX' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'jira', fn: 'confirmProposal', count: 3, purpose: 'Legacy Jira digest guard during confirmation' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'notion', fn: 'confirmProposal', count: 1, purpose: 'Legacy notion_digest confirmation' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'notion', fn: 'createReauthorizePreview', count: 2, purpose: 'Legacy notion_digest reauthorization preview' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'sheets', fn: 'createReauthorizePreview', count: 1, purpose: 'Legacy sheets_digest reauthorization preview' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'slack', fn: 'assertCalendarDigestCanResumeInTx', count: 1, purpose: 'Legacy calendar_digest Slack destination check' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'slack', fn: 'buildConfirmedDelivery', count: 1, purpose: 'Legacy digest Slack destination binding' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'slack', fn: 'fallbackAdapter', count: 1, purpose: 'Legacy Slack delivery adapter fallback' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'assertCalendarDigestCanResumeInTx', count: 2, purpose: 'Legacy calendar_digest Telegram destination check' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'assertJiraDigestConfigInTx', count: 1, purpose: 'Legacy myjira_digest Telegram destination check' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'buildConfirmedDelivery', count: 5, purpose: 'Legacy digest Telegram destination binding' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'createReauthorizePreview', count: 3, purpose: 'Legacy telegram_digest reauthorization preview' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'loadLiveTelegramLookup', count: 1, purpose: 'Load active personal Telegram connection for legacy digest' },
  { file: 'apps/chat-api/src/services/schedules/schedule-service.ts', id: 'telegram', fn: 'validateRetryInTx', count: 1, purpose: 'Legacy Telegram retry verification' },
];

function literalsByFunction(source: string, ids: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hit of collectServiceLiterals(source, ids)) {
    const key = `${hit.id}::${hit.fn}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function diffOrchestrationBudgets(
  sourcesByFile: ReadonlyMap<string, string>,
  ids: readonly string[],
  budgets: readonly OrchestrationLiteralBudget[],
): string[] {
  const expectedByKey = new Map<string, OrchestrationLiteralBudget>();
  const diffs: string[] = [];
  for (const entry of budgets) {
    const key = `${entry.file}::${entry.id}::${entry.fn}`;
    if (expectedByKey.has(key)) {
      diffs.push(`duplicate budget entry: ${key}`);
      continue;
    }
    expectedByKey.set(key, entry);
  }

  const actualByKey = new Map<string, number>();
  for (const [file, source] of sourcesByFile) {
    for (const [idAndFn, count] of literalsByFunction(source, ids)) {
      actualByKey.set(`${file}::${idAndFn}`, count);
    }
  }

  for (const [key, actualCount] of actualByKey) {
    const expected = expectedByKey.get(key);
    if (!expected) {
      diffs.push(`unexpected service branch ${key} (count=${actualCount})`);
    } else if (actualCount > expected.count) {
      diffs.push(
        `service branch count increased for ${key}: expected <= ${expected.count}, got ${actualCount}`,
      );
    } else if (actualCount < expected.count) {
      diffs.push(
        `stale budget for ${key}: actual=${actualCount} < baseline=${expected.count}; ratchet budget down`,
      );
    }
  }

  for (const [key, expected] of expectedByKey) {
    if (!actualByKey.has(key) && expected.count > 0) {
      diffs.push(
        `stale budget for ${key}: actual=0 < baseline=${expected.count}; remove resolved budget entry`,
      );
    }
  }

  return diffs.sort();
}

it('fails when a new service branch function is added even if total literal count stays unchanged', () => {
  const budget: readonly OrchestrationLiteralBudget[] = [
    { file: 'core.ts', id: 'gmail', fn: 'existingFn', count: 2, purpose: 'Existing branch' },
  ];
  const unchangedTotalWithNewBranch = new Map([
    [
      'core.ts',
      "function existingFn() { return 'gmail'; } function sneakedBranch() { return 'gmail'; }",
    ],
  ]);
  const diffs = diffOrchestrationBudgets(unchangedTotalWithNewBranch, ['gmail'], budget);
  expect(diffs.some((d) => d.includes('unexpected service branch core.ts::gmail::sneakedBranch'))).toBe(
    true,
  );
});

it('locks exact per-function budgets for opt-in services, myslack, and unmigrated shared core branches', () => {
  const optInSources = new Map(
    ORCHESTRATION_OPT_IN_FILES.map((file) => [file, readFileSync(join(root, file), 'utf8')]),
  );
  expect(
    diffOrchestrationBudgets(optInSources, OPT_IN_AND_MYSLACK_IDS, PHASE6_OPT_IN_ORCHESTRATION_BUDGET),
  ).toEqual([]);

  const sharedCoreSources = new Map(
    ORCHESTRATION_SHARED_CORE_FILES.map((file) => [file, readFileSync(join(root, file), 'utf8')]),
  );
  expect(
    diffOrchestrationBudgets(
      sharedCoreSources,
      REMAINING_SHARED_CORE_IDS,
      PHASE6_SHARED_CORE_ORCHESTRATION_BUDGET,
    ),
  ).toEqual([]);
});

it('rejects any unbudgeted opt-in or myslack literal injected into core plugin dispatchers', () => {
  const gatherDispatchFile = 'apps/chat-api/src/services/plugins/gather-dispatch.ts';
  const originalSource = readFileSync(join(root, gatherDispatchFile), 'utf8');
  const injectedSources = new Map(
    ORCHESTRATION_OPT_IN_FILES.map((file) => [
      file,
      file === gatherDispatchFile ? `${originalSource}\nconst x = 'gmail';\n` : readFileSync(join(root, file), 'utf8'),
    ]),
  );
  const diffs = diffOrchestrationBudgets(
    injectedSources,
    OPT_IN_AND_MYSLACK_IDS,
    PHASE6_OPT_IN_ORCHESTRATION_BUDGET,
  );
  expect(
    diffs.some((d) =>
      d.includes(`unexpected service branch ${gatherDispatchFile}::gmail::<module> (count=1)`),
    ),
  ).toBe(true);
});
