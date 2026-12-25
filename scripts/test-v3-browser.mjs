import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = resolve('node_modules/playwright/cli.js');

/**
 * Explicit routing classification for the four previously omitted Trello/Telegram
 * browser scenarios (TRELLO-AUDIT-13 / AUTO-09). Never claim native E2E for cases
 * that intercept API routes via Playwright page.route.
 */
export const OMITTED_SCENARIO_ROUTING = Object.freeze({
  'TRELLO:': {
    titlePrefix: 'TRELLO:',
    specFile: 'apps/chat-web/tests/browser/trello-oauth.spec.ts',
    executionMode: 'mocked_browser_routes',
    requiresSchedulesEnabled: true,
  },
  'TRELLO-E2E:': {
    titlePrefix: 'TRELLO-E2E:',
    specFile: 'apps/chat-web/tests/browser/trello-oauth.spec.ts',
    executionMode: 'real_backend_sandbox',
    requiresSchedulesEnabled: true,
  },
  'TELEGRAM-E2E-1:': {
    titlePrefix: 'TELEGRAM-E2E-1:',
    specFile: 'apps/chat-web/tests/browser/telegram-oauth-and-digest.spec.ts',
    executionMode: 'mocked_browser_routes',
    requiresSchedulesEnabled: true,
  },
  'TELEGRAM-E2E-2:': {
    titlePrefix: 'TELEGRAM-E2E-2:',
    specFile: 'apps/chat-web/tests/browser/telegram-oauth-and-digest.spec.ts',
    executionMode: 'real_backend_sandbox',
    requiresSchedulesEnabled: true,
  },
});

export const scenarios = [
  {name:'slack_assistant',grep:'SLACK-M4:'},
  {name:'slack_write',grep:'SLACK-M3:'},
  { name: 'slack_read', grep: 'SLACK-M2:' },
  { name: 'slack_oauth', grep: 'SLACK-02:' },
  { name: 'default', grep: 'login, chat, approval and execution|cancel a pending plan|edit a pending plan|AUTH-01:|AUTH-03:|FE-02:|FE-03:|FE-03b:|FE-04:|FE-04b:|FE-05:|FE-06A:|FE-06B:|FE-07:|FE-08:|FE-09:|FE-10:|FE-11:|FE-12:|AUTH-05:|GMAIL-03 off:|MYCALENDAR off:|MYSHEETS off:|W4-04:|SCHED-03 off:' },
  { name: 'auth02', grep: 'AUTH-02:' },
  { name: 'auth04', grep: 'AUTH-04:|AUTH-05 Google:' },
  { name: 'clarification', grep: 'clarification before plan|W4-04 clarification' },
  { name: 'partial_failure', grep: 'partial failure and skip' },
  { name: 'three_service', grep: 'three-service workflow resolves prior outputs' },
  { name: 'four_service', grep: 'approved four-service workflow resolves prior outputs' },
  { name: 'nine_service', grep: 'approved nine-service workflow resolves prior outputs across all 9 services' },
  { name: 'sheets_slack', grep: 'approved Sheets workflow carries updatedRange to Slack' },
  { name: 'calendar_slack', grep: 'approved Calendar workflow carries event url and start to Slack' },
  { name: 'notion_slack', grep: 'approved Notion workflow carries page url to Slack' },
  { name: 'telegram_slack', grep: 'approved Telegram workflow carries messageId to Slack' },
  { name: 'jira_slack', grep: 'G2A blocks legacy Jira workflow before plan or delivery' },
  { name: 'answer', grep: 'ANS-01:' },
  { name: 'gmail', grep: 'GMAIL-03:|OAUTH-01 from chat:' },
  { name: 'mycalendar', grep: 'MYCALENDAR:' },
  { name: 'mysheets', grep: 'MYSHEETS:' },
  { name: 'schedule', grep: 'SCHED-03:|GITHUB-DIGEST:' },
  {
    name: 'trello_telegram_mocked_ui',
    sandboxScenario: 'schedule',
    schedulesEnabled: true,
    grep: 'TRELLO:|TELEGRAM-E2E-1:',
    executionMode: 'mocked_browser_routes',
  },
  {
    name: 'trello_telegram_sandbox_e2e',
    sandboxScenario: 'schedule',
    schedulesEnabled: true,
    grep: 'TRELLO-E2E:|TELEGRAM-E2E-2:',
    executionMode: 'real_backend_sandbox',
  },
  {
    name: 'native_digest',
    sandboxScenario: 'schedule',
    schedulesEnabled: true,
    grep: 'NATIVE-DIGEST:',
    executionMode: 'real_backend_sandbox',
  },
  {
    name: 'sheets_digest_v2_recovery',
    schedulesEnabled: true,
    grep: 'Browser UI E2E \\(Mocked API\\): Sheets Digest V2 Preview',
    executionMode: 'mocked_browser_routes',
  },
  {
    name: 'external_connectors',
    sandboxScenario: 'external_connectors',
    externalConnectorsEnabled: true,
    externalOAuthEnabled: false,
    grep: 'EXT-03:',
    executionMode: 'real_backend_sandbox',
  },
  {
    name: 'external_connectors_oauth',
    sandboxScenario: 'external_connectors',
    externalConnectorsEnabled: true,
    externalOAuthEnabled: true,
    grep: 'EXT-04:',
    executionMode: 'real_backend_sandbox',
  },
];

export function resolveActiveScenarios(passArgs = process.argv.slice(2), envVars = process.env) {
  if (passArgs.length > 0) {
    const needsNativeDigest = passArgs.some((arg) => /native-digest|NATIVE-DIGEST:/.test(arg));
    const needsSchedule =
      needsNativeDigest ||
      passArgs.some((arg) =>
        /sched-03|github-oauth-and-digest|telegram-oauth-and-digest|trello-oauth|sheets-digest-v2-recovery|TRELLO:|TRELLO-E2E:|TELEGRAM-E2E-1:|TELEGRAM-E2E-2:/.test(
          arg
        )
      );
    const needsExternalOAuth = passArgs.some((arg) => /external-connectors-oauth|EXT-04:/.test(arg));
    const needsExternal =
      needsExternalOAuth || passArgs.some((arg) => /external-connectors|EXT-03:/.test(arg));
    const schedulesEnabled = needsSchedule
      ? (envVars.SCHEDULES_ENABLED || 'on') === 'on'
      : envVars.SCHEDULES_ENABLED === 'on';
    const sandboxScenario =
      envVars.SANDBOX_SCENARIO ||
      (needsExternal ? 'external_connectors' : needsSchedule ? 'schedule' : undefined);
    if (needsNativeDigest) {
      return [
        {
          name: 'native_digest',
          sandboxScenario,
          schedulesEnabled,
          passArgs,
        },
      ];
    }
    if (needsExternalOAuth) {
      return [
        {
          name: 'external_connectors_oauth',
          sandboxScenario,
          schedulesEnabled,
          externalConnectorsEnabled: true,
          externalOAuthEnabled: true,
          passArgs,
        },
      ];
    }
    if (needsExternal) {
      return [
        {
          name: 'external_connectors',
          sandboxScenario,
          schedulesEnabled,
          externalConnectorsEnabled: true,
          externalOAuthEnabled: false,
          passArgs,
        },
      ];
    }
    return [
      {
        name: needsSchedule ? 'schedule' : 'default',
        sandboxScenario,
        schedulesEnabled,
        passArgs,
      },
    ];
  }
  const selectedScenario = envVars.SCENARIO;
  return selectedScenario ? scenarios.filter((s) => s.name === selectedScenario) : scenarios;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  typeof import.meta.url === 'string' &&
  import.meta.url.startsWith('file:') &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const { assertBrowserV3Environment } = await import('./v3-local-env.mjs');
  const { startGoogleFixture } = await import('./google-oidc-fixture.mjs');
  const { startGmailBrowserFixture } = await import('./gmail-browser-fixture.mjs');
  const { startSlackOAuthFixture } = await import('./slack-oauth-fixture.mjs');
  const { startGitHubOAuthFixture } = await import('./github-oauth-fixture.mjs');
  const { startTrelloOAuthFixture } = await import('./trello-oauth-fixture.mjs');
  const { startSlackDigestFixture } = await import('./slack-digest-fixture.mjs');
  const { startTelegramDigestFixture } = await import('./telegram-digest-fixture.mjs');

  assertBrowserV3Environment(process.env);
  if (!process.env.DATABASE_URL || !process.env.CHAT_ADMIN_EMAIL || !process.env.CHAT_ADMIN_PASSWORD) {
    throw new Error('Browser E2E requires DATABASE_URL and provisioned CHAT_ADMIN_* credentials');
  }
  // Playwright fixtures and the API share encrypted rows across browser scenarios.
  const browserEnv = {
    ...process.env,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || randomBytes(32).toString('hex'),
  };

  const passArgs = process.argv.slice(2);
  if (passArgs.length > 0) {
    process.stdout.write(`Running v3 browser targeting: ${passArgs.join(' ')}\n`);
    const [activeTarget] = resolveActiveScenarios(passArgs, browserEnv);
    const env = { ...browserEnv, JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString('hex') };
    if (activeTarget?.sandboxScenario) {
      env.SANDBOX_SCENARIO = activeTarget.sandboxScenario;
    }
    if (activeTarget?.schedulesEnabled) {
      env.SCHEDULES_ENABLED = 'on';
    }
    env.EXTERNAL_CONNECTORS_ENABLED = activeTarget?.externalConnectorsEnabled
      ? 'on'
      : (browserEnv.EXTERNAL_CONNECTORS_ENABLED || 'off');
    env.EXTERNAL_OAUTH_ENABLED = activeTarget?.externalOAuthEnabled
      ? 'on'
      : activeTarget?.externalOAuthEnabled === false
        ? 'off'
        : (browserEnv.EXTERNAL_OAUTH_ENABLED || 'off');
    env.EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK = activeTarget?.externalConnectorsEnabled
      ? 'true'
      : (browserEnv.EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK || 'false');
    if (activeTarget?.externalOAuthEnabled) {
      env.APP_BASE_URL = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}`;
    }
    const stopPassFixtures = [];
    try {
      const webPort = env.V3_WEB_PORT || 5174;
      if (passArgs.some((arg) => /github-oauth-and-digest|native-digest|NATIVE-DIGEST:/.test(arg))) {
        const redirectUri = `http://127.0.0.1:${webPort}/connections/github/callback`;
        const fixture = await startGitHubOAuthFixture({ redirectUri });
        const slackFixture = await startSlackDigestFixture();
        stopPassFixtures.push(fixture.stop, slackFixture.stop);
        Object.assign(env, {
          APP_BASE_URL: `http://127.0.0.1:${webPort}`,
          GITHUB_OAUTH_CLIENT_ID: 'github-fixture-client',
          GITHUB_OAUTH_CLIENT_SECRET: 'github-fixture-secret',
          GITHUB_OAUTH_REDIRECT_URI: redirectUri,
          GITHUB_OAUTH_AUTH_URL: `${fixture.origin}/authorize`,
          GITHUB_OAUTH_TOKEN_URL: `${fixture.origin}/token`,
          GITHUB_API_BASE_URL: fixture.origin,
          SLACK_SANDBOX_API_BASE_URL: slackFixture.origin,
        });
      }
      if (passArgs.some((arg) => /native-digest|NATIVE-DIGEST:/.test(arg))) {
        const trelloRedirectUri = `http://127.0.0.1:${webPort}/connections/trello/callback`;
        const trelloFixture = await startTrelloOAuthFixture({ redirectUri: trelloRedirectUri });
        const telegramFixture = await startTelegramDigestFixture();
        stopPassFixtures.push(trelloFixture.stop, telegramFixture.stop);
        Object.assign(env, {
          TRELLO_OAUTH_CLIENT_ID: 'trello-fixture-client',
          TRELLO_OAUTH_CLIENT_SECRET: 'trello-fixture-secret',
          TRELLO_OAUTH_REDIRECT_URI: trelloRedirectUri,
          TRELLO_OAUTH_AUTH_URL: `${trelloFixture.origin}/authorize`,
          TRELLO_OAUTH_TOKEN_URL: `${trelloFixture.origin}/oauth/token`,
          TRELLO_API_BASE_URL: trelloFixture.origin,
          TELEGRAM_BOT_TOKEN: '123456789:fixture_telegram_bot_token_12345',
          TELEGRAM_BOT_USERNAME: 'planora_fixture_bot',
          TELEGRAM_WEB_CALLBACK_URL: `http://127.0.0.1:${webPort}/connections/telegram/callback`,
          TELEGRAM_API_BASE_URL: telegramFixture.origin,
        });
      }
      const hasExplicitGrep = passArgs.some(
        (arg) =>
          arg === '--grep' ||
          arg === '-g' ||
          arg.startsWith('--grep=') ||
          arg.startsWith('-g='),
      );
      if (
        activeTarget?.name === 'native_digest' &&
        !hasExplicitGrep &&
        !process.env.GENERIC_DIGEST_CREATE_ENABLED
      ) {
        const pass1 = spawnSync(
          process.execPath,
          [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', ...passArgs, '--grep', 'NATIVE-DIGEST:'],
          { env: { ...env, GENERIC_DIGEST_CREATE_ENABLED: 'on' }, stdio: 'inherit' },
        );
        if (pass1.error) throw pass1.error;
        if (pass1.status !== 0) {
          process.exitCode = pass1.status ?? 1;
        } else {
          process.stdout.write('Running v3 browser rollback drill pass 2 (GENERIC_DIGEST_CREATE_ENABLED=off)\n');
          const pass2 = spawnSync(
            process.execPath,
            [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', ...passArgs, '--grep', 'NATIVE-DIGEST-ROLLBACK-OFF:'],
            { env: { ...env, GENERIC_DIGEST_CREATE_ENABLED: 'off' }, stdio: 'inherit' },
          );
          if (pass2.error) throw pass2.error;
          process.exitCode = pass2.status ?? 0;
        }
      } else {
        const result = spawnSync(process.execPath, [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', ...passArgs], {
          env, stdio: 'inherit',
        });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 0;
      }
    } finally {
      for (const stopFn of stopPassFixtures.reverse()) {
        await stopFn?.();
      }
    }
    process.exit(process.exitCode ?? 0);
  }

  const runScenarios = resolveActiveScenarios([], process.env);

  for (const scenario of runScenarios) {
    process.stdout.write(`Running v3 browser scenario: ${scenario.name}\n`);
    // The API child and native HTTP fixtures must verify the same browser bearer.
    // Generate a shared private key before spawning when no key was supplied.
    const env = { ...browserEnv, JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString('hex') };
    if (['default', 'auth02', 'auth04'].includes(scenario.name)) delete env.SANDBOX_SCENARIO;
    else env.SANDBOX_SCENARIO = scenario.sandboxScenario ?? scenario.name;
    // Keep every existing group on the old read-only policy regardless of the invoking shell.
    env.PLANNER_READ_ANSWERS = scenario.name === 'answer' ? 'on' : 'off';
    env.GMAIL_ENABLED = ['gmail', 'sheets_digest_v2_recovery'].includes(scenario.name) ? 'on' : 'off';
    env.MYCALENDAR_ENABLED = scenario.name === 'mycalendar' ? 'on' : 'off';
    env.MYSHEETS_ENABLED = ['mysheets', 'sheets_digest_v2_recovery'].includes(scenario.name) ? 'on' : 'off';
    env.SCHEDULES_ENABLED = (['schedule', 'sheets_digest_v2_recovery'].includes(scenario.name) || scenario.schedulesEnabled) ? 'on' : 'off';
    env.MYSLACK_ENABLED = ['slack_oauth','slack_read','slack_write','slack_assistant'].includes(scenario.name) ? 'on' : 'off';
    env.MYSLACK_AUTOMATION_ENABLED='off';
    env.MYSLACK_WRITES_ENABLED=scenario.name==='slack_write'?'on':'off';
    env.EXTERNAL_CONNECTORS_ENABLED = scenario.externalConnectorsEnabled ? 'on' : 'off';
    env.EXTERNAL_OAUTH_ENABLED = scenario.externalOAuthEnabled ? 'on' : 'off';
    env.EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK = scenario.externalConnectorsEnabled ? 'true' : 'false';
    if (scenario.externalOAuthEnabled) {
      env.APP_BASE_URL = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}`;
    }
    if (scenario.name === 'answer') env.PLANNER_SEARCH_MODE = 'llm';
    if (scenario.name === 'auth02') env.AUTH_SIGNUP_ENABLED = 'true';
    let stopFixture;
    const stopExtraFixtures = [];
    try {
      if (['slack_oauth','slack_read','slack_write','slack_assistant'].includes(scenario.name)) {
        if(['slack_oauth','slack_assistant'].includes(scenario.name))delete env.SANDBOX_SCENARIO;
        const redirectUri = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}/connections/myslack/callback`;
        const fixture = await startSlackOAuthFixture({ redirectUri,readFixtures:['slack_read','slack_assistant'].includes(scenario.name),writeFixtures:scenario.name==='slack_write' }); stopFixture = fixture.stop;
        Object.assign(env, { MYSLACK_APP_ID: 'A_FIXTURE', MYSLACK_OAUTH_CLIENT_ID: 'slack-fixture-client', MYSLACK_OAUTH_CLIENT_SECRET: 'slack-fixture-secret', MYSLACK_OAUTH_REDIRECT_URI: redirectUri,
          MYSLACK_OAUTH_AUTH_URL: fixture.origin + '/authorize', MYSLACK_API_BASE_URL: fixture.origin + '/api' });
        if(['slack_read','slack_write','slack_assistant'].includes(scenario.name))Object.assign(env,{LLM_PROVIDER:'gemini',GEMINI_MODEL:'gemini-2.5-flash',RUNTIME_ACCOUNT_ID:'SLACK_M2_BROWSER',SLACK_SIGNING_SECRET:'fixture-slack-signing-secret-m2'});
      }
      if (scenario.name === 'gmail') {
        const redirectUri = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}/connections/gmail/callback`;
        const fixture = await startGmailBrowserFixture({ redirectUri }); stopFixture = fixture.stop;
        Object.assign(env, {
          GMAIL_OAUTH_CLIENT_ID: 'gmail-test.apps.googleusercontent.com', GMAIL_OAUTH_CLIENT_SECRET: 'fake-gmail-secret', GMAIL_OAUTH_REDIRECT_URI: redirectUri,
          GMAIL_OAUTH_AUTH_URL: `${fixture.origin}/o/oauth2/v2/auth`, GMAIL_OAUTH_TOKEN_URL: `${fixture.origin}/token`, GMAIL_OAUTH_REVOKE_URL: `${fixture.origin}/revoke`, GMAIL_API_BASE_URL: fixture.origin,
        });
      }
      if (scenario.name === 'mycalendar') {
        const redirectUri = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}/connections/mycalendar/callback`;
        const fixture = await startGmailBrowserFixture({ redirectUri }); stopFixture = fixture.stop;
        Object.assign(env, {
          MYCALENDAR_OAUTH_CLIENT_ID: 'mycalendar-test.apps.googleusercontent.com', MYCALENDAR_OAUTH_CLIENT_SECRET: 'fake-mycalendar-secret', MYCALENDAR_OAUTH_REDIRECT_URI: redirectUri,
          MYCALENDAR_OAUTH_AUTH_URL: `${fixture.origin}/o/oauth2/v2/auth`, MYCALENDAR_OAUTH_TOKEN_URL: `${fixture.origin}/token`, MYCALENDAR_OAUTH_REVOKE_URL: `${fixture.origin}/revoke`, MYCALENDAR_API_BASE_URL: fixture.origin,
        });
      }
      if (scenario.name === 'mysheets') {
        const redirectUri = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}/connections/mysheets/callback`;
        const fixture = await startGmailBrowserFixture({ redirectUri }); stopFixture = fixture.stop;
        Object.assign(env, {
          MYSHEETS_OAUTH_CLIENT_ID: 'mysheets-test.apps.googleusercontent.com', MYSHEETS_OAUTH_CLIENT_SECRET: 'fake-mysheets-secret', MYSHEETS_OAUTH_REDIRECT_URI: redirectUri,
          MYSHEETS_OAUTH_AUTH_URL: `${fixture.origin}/o/oauth2/v2/auth`, MYSHEETS_OAUTH_TOKEN_URL: `${fixture.origin}/token`, MYSHEETS_OAUTH_REVOKE_URL: `${fixture.origin}/revoke`, MYSHEETS_API_BASE_URL: fixture.origin,
        });
      }
      if (scenario.name === 'auth04') {
        const redirectUri = `http://127.0.0.1:${env.V3_WEB_PORT || 5174}/auth/google/callback`;
        const fixture = await startGoogleFixture({ redirectUri });
        stopFixture = fixture.stop;
        Object.assign(env, {
          AUTH_SIGNUP_ENABLED: 'true', GOOGLE_OAUTH_CLIENT_ID: 'auth04-test.apps.googleusercontent.com',
          GOOGLE_OAUTH_CLIENT_SECRET: 'fake-oidc-secret',
          GOOGLE_OAUTH_REDIRECT_URI: redirectUri,
          GOOGLE_OAUTH_AUTH_URL: `${fixture.origin}/authorize`,
          GOOGLE_OAUTH_TOKEN_URL: `${fixture.origin}/token`,
          GOOGLE_OAUTH_JWKS_URL: `${fixture.origin}/jwks`,
        });
      }
      if (scenario.name === 'schedule' || scenario.name === 'native_digest') {
        const webPort = env.V3_WEB_PORT || 5174;
        const redirectUri = `http://127.0.0.1:${webPort}/connections/github/callback`;
        const fixture = await startGitHubOAuthFixture({ redirectUri });
        const slackFixture = await startSlackDigestFixture();
        stopFixture = fixture.stop;
        stopExtraFixtures.push(slackFixture.stop);
        Object.assign(env, {
          APP_BASE_URL: `http://127.0.0.1:${webPort}`,
          GITHUB_OAUTH_CLIENT_ID: 'github-fixture-client',
          GITHUB_OAUTH_CLIENT_SECRET: 'github-fixture-secret',
          GITHUB_OAUTH_REDIRECT_URI: redirectUri,
          GITHUB_OAUTH_AUTH_URL: `${fixture.origin}/authorize`,
          GITHUB_OAUTH_TOKEN_URL: `${fixture.origin}/token`,
          GITHUB_API_BASE_URL: fixture.origin,
          SLACK_SANDBOX_API_BASE_URL: slackFixture.origin,
        });
        if (scenario.name === 'native_digest') {
          const trelloRedirectUri = `http://127.0.0.1:${webPort}/connections/trello/callback`;
          const trelloFixture = await startTrelloOAuthFixture({ redirectUri: trelloRedirectUri });
          const telegramFixture = await startTelegramDigestFixture();
          stopExtraFixtures.push(trelloFixture.stop, telegramFixture.stop);
          Object.assign(env, {
            TRELLO_OAUTH_CLIENT_ID: 'trello-fixture-client',
            TRELLO_OAUTH_CLIENT_SECRET: 'trello-fixture-secret',
            TRELLO_OAUTH_REDIRECT_URI: trelloRedirectUri,
            TRELLO_OAUTH_AUTH_URL: `${trelloFixture.origin}/authorize`,
            TRELLO_OAUTH_TOKEN_URL: `${trelloFixture.origin}/oauth/token`,
            TRELLO_API_BASE_URL: trelloFixture.origin,
            TELEGRAM_BOT_TOKEN: '123456789:fixture_telegram_bot_token_12345',
            TELEGRAM_BOT_USERNAME: 'planora_fixture_bot',
            TELEGRAM_WEB_CALLBACK_URL: `http://127.0.0.1:${webPort}/connections/telegram/callback`,
            TELEGRAM_API_BASE_URL: telegramFixture.origin,
          });
        }
      }
      if (scenario.name === 'native_digest' && !process.env.GREP) {
        const pass1 = spawnSync(
          process.execPath,
          [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', '--grep', 'NATIVE-DIGEST:'],
          { env: { ...env, GENERIC_DIGEST_CREATE_ENABLED: 'on' }, stdio: 'inherit' },
        );
        if (pass1.error) throw pass1.error;
        if (pass1.status !== 0) {
          process.exitCode = pass1.status ?? 1;
          break;
        }
        process.stdout.write('Running v3 browser rollback drill pass 2 (GENERIC_DIGEST_CREATE_ENABLED=off)\n');
        const pass2 = spawnSync(
          process.execPath,
          [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', '--grep', 'NATIVE-DIGEST-ROLLBACK-OFF:'],
          { env: { ...env, GENERIC_DIGEST_CREATE_ENABLED: 'off' }, stdio: 'inherit' },
        );
        if (pass2.error) throw pass2.error;
        if (pass2.status !== 0) {
          process.exitCode = pass2.status ?? 1;
          break;
        }
      } else {
        const grepPattern = process.env.GREP ?? scenario.grep;
        const result = spawnSync(process.execPath, [cli, 'test', '--config', 'apps/chat-web/playwright.config.ts', '--grep', grepPattern], {
          env, stdio: 'inherit',
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
          process.exitCode = result.status ?? 1;
          break;
        }
      }
    } finally {
      for (const stopFn of stopExtraFixtures.reverse()) {
        await stopFn?.();
      }
      await stopFixture?.();
    }
  }
}
